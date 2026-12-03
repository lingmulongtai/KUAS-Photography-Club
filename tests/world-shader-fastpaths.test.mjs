import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import { createPanoramaCity } from '../src/scripts/hero/panorama-city.ts';

function loadHeroModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv, ENV_GLSL, CLOUD_SHADOW_GLSL, SHADOW_GLSL } from './src/scripts/hero/env.ts';
        export { buildTerrain } from './src/scripts/hero/terrain.ts';
        export { BUILDING_FS, buildCity } from './src/scripts/hero/buildings.ts';
        export { buildCars } from './src/scripts/hero/cars.ts';
        export { LINE } from './src/scripts/hero/lines-data.ts';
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

function extractGlslFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `found ${signature}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`unclosed ${signature}`);
}

const { createEnv, ENV_GLSL, CLOUD_SHADOW_GLSL, SHADOW_GLSL, buildTerrain, BUILDING_FS, buildCity, buildCars, LINE } = loadHeroModules();

test('createEnv initializes uCloudShadowCover > 0.005 and neutral season defaults', () => {
  const env = createEnv();
  assert.equal(env.uSnow.value, 0);
  assert.equal(env.uAutumn.value, 0);
  assert.equal(env.uSummer.value, 0);
  assert.equal(env.uSunbreak.value, 0);
  assert.equal(env.uShadowOn.value, 0);
  assert.equal(env.uCloudShadowOn.value, 0);
  assert.ok(env.uCloudShadowCover.value > 0.005, 'default uCloudShadowCover stays above early-out threshold');
});

test('env shaders implement seasonal, shade, cloudShadow, and two-stage sunShadow fast paths safely', () => {
  const seasonalFn = extractGlslFunction(ENV_GLSL, 'vec3 seasonalSurface(vec3 albedo,vec3 n,vec3 wp)');
  const snowGuard = seasonalFn.indexOf('if (uSnow <= .001) return albedo;');
  const snowNoise = seasonalFn.indexOf('vnoise(');
  assert.ok(snowGuard >= 0 && snowNoise > snowGuard, 'seasonalSurface exits before vnoise when uSnow <= .001');

  const surveyedFn = extractGlslFunction(ENV_GLSL, 'vec3 surveyedGroundAlbedo(vec3 photo)');
  assert.match(surveyedFn, /if\s*\(uAutumn\s*<=\s*\.001\s*&&\s*uSummer\s*<=\s*\.001\)\s*return/);

  const shadeFn = extractGlslFunction(ENV_GLSL, 'vec3 shade(vec3 albedo, vec3 n, vec3 wp, float sh)');
  const shadeGuard = shadeFn.indexOf('if (sh > .62 && uSunbreak > .005)');
  const halfVIdx = shadeFn.indexOf('halfV');
  const powIdx = shadeFn.indexOf('pow(');
  assert.ok(shadeGuard >= 0 && halfVIdx > shadeGuard && powIdx > shadeGuard, 'shade guards sunbreak specular work behind sh > .62 && uSunbreak > .005');

  const cloudFn = extractGlslFunction(CLOUD_SHADOW_GLSL, 'float cloudShadow(vec3 wp)');
  assert.match(cloudFn, /if\s*\(uCloudShadowOn\s*<\s*\.5\s*\|\|\s*uSunDir\.y\s*<=\s*\.01\s*\|\|\s*uCloudShadowCover\s*<=\s*\.005\)\s*return\s*1\./);

  const sunFn = extractGlslFunction(SHADOW_GLSL, 'float sunShadow(vec3 wp, vec3 n)');
  const sunCode = sunFn.replace(/\/\/.*$/gm, '');
  const dxIdx = sunCode.indexOf('dFdx(wp)');
  const dyIdx = sunCode.indexOf('dFdy(wp)');
  const offIdx = sunCode.indexOf('if (uShadowOn < .5) return 1.;');
  const projIdx = sunCode.indexOf('uShadowMatrix * vec4(wp + n * uShadowWorld * 1.5, 1.)');
  const s5Idx = sunCode.indexOf('float s5 =');
  const umbraIdx = sunCode.indexOf('if (s5 <= .0005) return 0.;');
  const s4GuardIdx = sunCode.indexOf('if (s5 < 4.9995)');
  const s4Idx = sunCode.indexOf('float s4 =');
  const cloudCallIdx = sunCode.indexOf('cloudShadow(wp)');
  assert.ok(dxIdx >= 0 && dyIdx > dxIdx && offIdx > dyIdx, 'dFdx/dFdy run first in uniform control flow');
  assert.ok(projIdx > offIdx && s5Idx > projIdx, 'shadow projection runs before shadow taps');
  assert.match(sunCode, /if\s*\(p\.x\s*>\s*0\.\s*&&\s*p\.x\s*<\s*1\.\s*&&\s*p\.y\s*>\s*0\.\s*&&\s*p\.y\s*<\s*1\.\s*&&\s*p\.z\s*<\s*1\.\)/);
  assert.ok(umbraIdx > s5Idx && s4GuardIdx > umbraIdx && s4Idx > s4GuardIdx && cloudCallIdx > s4Idx);
  assert.match(sunCode, /s\s*=\s*\(s5\s*\+\s*s4\)\s*\/\s*9\.;/);
  assert.match(sunCode, /return\s+s\s*\*\s*cloudShadow\(wp\);/);
  assert.equal((sunCode.match(/\bcloudShadow\s*\(/g) ?? []).length, 1, 'sunShadow calls cloudShadow() at one call site to prevent multi-inline FXC bloat');
  assert.equal(sunCode.includes('dot(n, uSunDir)'), false, 'must not early-out on negative dot(n, uSunDir) because trees.ts needs backlit sh');
  const shadowLookups = sunCode.match(/textureLod\(\s*uShadowMap\s*,[^\n;]+,\s*0\.\s*\)/g) ?? [];
  assert.equal(shadowLookups.length, 9, 'all 9 shadow map taps use explicit textureLod(..., 0.)');
  assert.equal(/texture(?:2D)?\(\s*uShadowMap/.test(sunFn), false, 'no implicit-gradient shadow map lookups');
});

test('terrain shader guards seasonal tinting, reuses p gradients, and defers bay handoff discard past derivatives', () => {
  const env = createEnv();
  const dummy = new THREE.DataTexture(new Uint8Array([128, 255, 128, 255]), 1, 1);
  dummy.needsUpdate = true;
  const box = [-1000, -1000, 1000, 1000];
  const terrain = buildTerrain(env, { bounds: box, height: () => 20 }, { x: 0, z: 0 }, {
    aerialWide: dummy, aerialWideBox: box, aerialCity: dummy, aerialCityBox: box,
    normalFar: dummy, normalFarBox: box, normalNear: dummy, normalNearBox: box,
  }, 8);
  const fs = terrain.mesh.children[0].material.fragmentShader;
  assert.match(fs, /if\s*\(uAutumn\s*>\s*\.001\s*\|\|\s*uSummer\s*>\s*\.001\)/);
  assert.equal((fs.match(/dFdx\(p\)/g) ?? []).length, 1, 'dFdx(p) computed once and reused');
  const lastShadow = fs.indexOf('sunShadow(');
  const firstDiscard = fs.indexOf('discard;');
  assert.ok(lastShadow >= 0 && firstDiscard > lastShadow, 'all discards happen after screen derivatives and sunShadow');
});

test('buildings shader evaluates derivatives first, gates reflections and daytime night-windows, and caches steady detail LOD scans', () => {
  const firstDiscard = BUILDING_FS.indexOf('discard;');
  assert.ok(firstDiscard > BUILDING_FS.indexOf('sunShadow(vWorld, n)'));
  assert.ok(firstDiscard > BUILDING_FS.indexOf('fwidth(vWall)'));
  assert.ok(firstDiscard > BUILDING_FS.indexOf('dFdx(vWorld)'));
  assert.ok(BUILDING_FS.includes('if (paneCoverage > .001)'));
  assert.ok(BUILDING_FS.includes('if (uCity > .001)'));

  const house = { x: 20, z: 20, w: 12, d: 8, h: 14, angle: 0, ground: 0, kind: 1 };
  const city = buildCity(createEnv(), { height: () => 0 }, { boxes: [house], polys: [] });
  assert.equal(city.updateLod({ x: 20, y: 20, z: 20 }), false);
  assert.equal(city.updateLod({ x: 20, y: 20, z: 20 }), false);
  assert.equal(city.updateLod({ x: 20, y: 20, z: 20 }), false);
  city.dispose();
});

test('cars.ts scales counts and signal caps by quality tier and skips untouched buffers when dt === 0', () => {
  const lines = [];
  const step = 300;
  for (let gx = -11; gx <= 11; gx++) {
    for (let gz = -11; gz <= 11; gz++) {
      const x = gx * step, z = gz * step;
      if (gx < 11) lines.push({ kind: LINE.road, attr: 4, pts: new Float32Array([x, z, x + step, z]) });
      if (gz < 11) lines.push({ kind: LINE.road, attr: 4, pts: new Float32Array([x, z, x, z + step]) });
    }
  }
  const env = { uTime: { value: 10 }, uCity: { value: 1 } };
  const hf = { height: () => 0 };
  const low = buildCars(env, hf, lines, 0.55);
  const mid = buildCars(env, hf, lines, 0.85);
  const high = buildCars(env, hf, lines, 1.0);
  const signalCount = carsObj => carsObj.group.children[2].children[0].count / 4;

  assert.ok(low.count < mid.count && mid.count < high.count, `expected ${low.count} < ${mid.count} < ${high.count}`);
  assert.ok(low.count <= 4000 && mid.count <= 7800 && high.count <= 12000);
  const lowSignals = signalCount(low), midSignals = signalCount(mid), highSignals = signalCount(high);
  assert.ok(lowSignals >= 256 && lowSignals <= 260, `low signal cap ${lowSignals}`);
  assert.ok(midSignals >= 416 && midSignals <= 420, `mid signal cap ${midSignals}`);
  assert.ok(highSignals >= 516 && highSignals <= 520, `high signal cap ${highSignals}`);

  const camera = new THREE.PerspectiveCamera(60, 1.5, 1, 20000);
  camera.position.set(0, 600, 1200);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const frustum = new THREE.Frustum().setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
  mid.update(0.1, frustum);

  const bodiesGeo = mid.group.children[0].geometry;
  const lampsGeo = mid.group.children[1].geometry;
  const iPos = bodiesGeo.getAttribute('iPos');
  const iDir = bodiesGeo.getAttribute('iDir');
  const iColor = bodiesGeo.getAttribute('iColor');
  const aLight = lampsGeo.getAttribute('aLightPosition');
  const aDir = lampsGeo.getAttribute('aDir');
  const snapshot = () => [iPos.version, iDir.version, iColor.version, aLight.version, aDir.version];

  const v0 = snapshot();
  mid.update(0, frustum);
  assert.deepEqual(snapshot(), v0, 'identical dt=0 update leaves every buffer version untouched');

  env.uCity.value = 0;
  mid.update(0, frustum);
  assert.equal(lampsGeo.instanceCount, 0);
  assert.equal(mid.group.children[1].visible, false);
  assert.deepEqual(snapshot(), v0, 'turning lights off at dt=0 avoids uploading body or lamp buffers');

  env.uCity.value = 1;
  mid.update(0, frustum);
  assert.equal(lampsGeo.instanceCount, 2 * bodiesGeo.instanceCount);
  assert.equal(mid.group.children[1].visible, true);
  assert.equal(iPos.version, v0[0], 'turning lights on at dt=0 keeps body positions untouched');
  assert.equal(iDir.version, v0[1], 'turning lights on at dt=0 keeps body headings untouched');
  assert.equal(iColor.version, v0[2], 'turning lights on at dt=0 keeps body colors untouched');
  assert.ok(aLight.version > v0[3] && aDir.version > v0[4], 'lamp buffers upload when lights turn on');

  const v1 = snapshot();
  camera.position.set(1800, 600, 1200);
  camera.lookAt(1800, 0, 0);
  camera.updateMatrixWorld();
  frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  mid.update(0, frustum);
  assert.ok(iPos.version > v1[0], 'moving the frustum at dt=0 still re-culls cars');
});

test('panorama-city steady render reuses active meshes cleanly across frames', () => {
  const previous = globalThis.Worker;
  const jobs = [];
  globalThis.Worker = class {
    constructor() { jobs.push(this); }
    postMessage() {}
    terminate() {}
  };
  try {
    const eye = { x: 1000, y: 10, z: 0 };
    const root = new THREE.Group();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([500, -6, -12, 500, 6, -12, 500, 6, 12], 3));
    geometry.setAttribute('aInfo', new THREE.Float32BufferAttribute(new Float32Array(12), 4));
    geometry.setAttribute('aWall', new THREE.Float32BufferAttribute(new Float32Array(6), 2));
    const mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial());
    root.add(mesh);

    const cache = createPanoramaCity([root], eye);
    const camera = new THREE.PerspectiveCamera();
    camera.position.copy(eye);
    camera.updateMatrixWorld();

    let draws = 0;
    cache.render(camera, () => { draws++; });
    assert.equal(jobs.length, 1);
    jobs[0].onmessage({ data: [{ indices: new Uint32Array([0, 1, 2]) }] });

    for (let f = 0; f < 5; f++) {
      cache.render(camera, () => {
        draws++;
        assert.equal(mesh.visible, false);
        assert.equal(cache.group.visible, true);
      });
      assert.equal(mesh.visible, true);
      assert.equal(cache.group.visible, false);
    }
    assert.equal(draws, 6);
    assert.equal(jobs.length, 1, 'steady frames do not respawn visibility worker');
  } finally {
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  }
});
