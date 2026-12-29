import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { createEnv, ENV_GLSL } from '../src/scripts/hero/env.ts';
import {
  SURFACE_WEATHER_GLSL,
  VALLEY_MIST_GLSL,
  computeValleyMistColor,
  computeValleyMistParams,
} from '../src/scripts/hero/valley-mist-glsl.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('computeValleyMistParams produces crisp midday early-out, authentic Kyoto/Kameoka/Biwa dawn mist, post-rain steam, and smooth basin blending', () => {
  // 1. Clear midday -> exact 0 density (GPU early-out, zero ALU cost)
  const midday = computeValleyMistParams({
    sunAltDeg: 38,
    minutesJst: 13 * 60,
    wetness: 0,
    rainIntensity: 0,
    fogDensity: 4.2e-5,
    autumn: 0,
    spring: 0,
    snow: 0,
    inKansai: true,
    camWx: 0,
    camWz: 0,
    groundUnderCamY: 42,
    explicitFog: false,
  });
  assert.equal(midday.density, 0, 'clear midday must snap to exact 0 for GPU early-out');
  assert.ok(Math.abs(midday.baseY - 38) < 2, `Kyoto Basin floor should sit near 38 m, got ${midday.baseY}`);

  // 2. Kameoka Mist Terrace autumn dawn (丹波霧) -> strong sea-of-clouds around ~102 m basin floor
  const kameokaDawn = computeValleyMistParams({
    sunAltDeg: 2.5,
    minutesJst: 6 * 60 + 10,
    wetness: 0,
    rainIntensity: 0,
    fogDensity: 4.5e-5,
    autumn: 1,
    spring: 0,
    snow: 0,
    inKansai: true,
    camWx: -17200,
    camWz: -3200,
    groundUnderCamY: 260,
    explicitFog: false,
  });
  assert.ok(kameokaDawn.density > 0.0022, `Kameoka autumn dawn mist should be rich (>0.0022), got ${kameokaDawn.density}`);
  assert.ok(Math.abs(kameokaDawn.baseY - 102) < 3, `Kameoka basin floor should sit near 102 m, got ${kameokaDawn.baseY}`);
  assert.ok(kameokaDawn.warmGlow > 0.7, `dawn warmGlow should glow (>0.7), got ${kameokaDawn.warmGlow}`);

  // 3. Kyoto Basin morning mist -> gentle sea of clouds at ~38 m floor
  const kyotoDawn = computeValleyMistParams({
    sunAltDeg: 3.0,
    minutesJst: 6 * 60 + 20,
    wetness: 0,
    rainIntensity: 0,
    fogDensity: 4.4e-5,
    autumn: 0.4,
    spring: 0,
    snow: 0,
    inKansai: true,
    camWx: 0,
    camWz: 0,
    groundUnderCamY: 45,
    explicitFog: false,
  });
  assert.ok(kyotoDawn.density > 0.0012 && kyotoDawn.density < kameokaDawn.density);
  assert.ok(Math.abs(kyotoDawn.baseY - 38) < 2);

  // 4. Lake Biwa morning mist -> ~86 m lake level
  const biwaDawn = computeValleyMistParams({
    sunAltDeg: 3.0,
    minutesJst: 6 * 60 + 15,
    wetness: 0,
    rainIntensity: 0,
    fogDensity: 4.4e-5,
    autumn: 0,
    spring: 0,
    snow: 0,
    inKansai: true,
    camWx: 16000,
    camWz: 0,
    groundUnderCamY: 86,
    explicitFog: false,
  });
  assert.ok(Math.abs(biwaDawn.baseY - 86) < 3, `Biwa mist baseY should sit near 86 m, got ${biwaDawn.baseY}`);
  assert.ok(biwaDawn.density > 0.0012);

  // 5. Smooth spatial sweep from Kyoto Basin (0) -> Kameoka Basin (-17200) has zero discontinuous jumps
  let prevBaseY = kyotoDawn.baseY;
  for (let x = -500; x >= -17500; x -= 500) {
    const p = computeValleyMistParams({
      sunAltDeg: 3.0,
      minutesJst: 380,
      wetness: 0,
      rainIntensity: 0,
      fogDensity: 4.4e-5,
      autumn: 0.5,
      spring: 0,
      snow: 0,
      inKansai: true,
      camWx: x,
      camWz: -1500,
      groundUnderCamY: 120,
      explicitFog: false,
    });
    assert.ok(Math.abs(p.baseY - prevBaseY) < 9.0, `baseY jump too steep at x=${x}: ${prevBaseY} -> ${p.baseY}`);
    prevBaseY = p.baseY;
  }

  // 6. Post-rain clearing raises moist mountain steam even at midday
  const postRain = computeValleyMistParams({
    sunAltDeg: 28,
    minutesJst: 13 * 60,
    wetness: 0.82,
    rainIntensity: 0.05,
    fogDensity: 5.2e-5,
    autumn: 0,
    spring: 0,
    snow: 0,
    inKansai: true,
    camWx: 0,
    camWz: 0,
    groundUnderCamY: 42,
    explicitFog: false,
  });
  assert.ok(postRain.density > 0.0008, `post-rain steam should appear (>0.0008), got ${postRain.density}`);

  // 7. Explicit fog boosts density and relaxes coastal sea suppression
  const fogPreset = computeValleyMistParams({
    sunAltDeg: 30,
    minutesJst: 12 * 60,
    wetness: 0.22,
    rainIntensity: 0,
    fogDensity: 1.2e-4,
    autumn: 0,
    spring: 0,
    snow: 0,
    inKansai: true,
    camWx: -25000,
    camWz: 35000,
    groundUnderCamY: 2,
    explicitFog: true,
  });
  assert.ok(fogPreset.density > 0.0012);
  assert.ok(fogPreset.seaSuppress < 0.45, `explicit fog should relax seaSuppress, got ${fogPreset.seaSuppress}`);

  // 8. Nationwide alpine overlook (Fuji Unkai) adapts cleanly without NaN
  const fujiUnkai = computeValleyMistParams({
    sunAltDeg: 1.5,
    minutesJst: 5 * 60 + 25,
    wetness: 0,
    rainIntensity: 0,
    fogDensity: 4.5e-5,
    autumn: 0.6,
    spring: 0,
    snow: 0,
    inKansai: false,
    camWx: 280000,
    camWz: -40000,
    groundUnderCamY: 1120,
    explicitFog: false,
  });
  assert.ok(fujiUnkai.baseY >= 700 && fujiUnkai.baseY <= 950, `Fuji Unkai valley floor should track basin (~800 m), got ${fujiUnkai.baseY}`);
  assert.ok(fujiUnkai.density > 0.0014);

  // 9. Volumetric 3D mist coordination halves analytical density to prevent double-layering, and `out` reuses object cleanly
  const outBuf = { density: 0, baseY: 0, scaleH: 0, seaSuppress: 0, warmGlow: 0 };
  const kameokaVol = computeValleyMistParams(
    {
      sunAltDeg: 2.5,
      minutesJst: 6 * 60 + 10,
      wetness: 0,
      rainIntensity: 0,
      fogDensity: 4.5e-5,
      autumn: 1,
      spring: 0,
      snow: 0,
      inKansai: true,
      camWx: -17200,
      camWz: -3200,
      groundUnderCamY: 260,
      explicitFog: false,
      volumetricMistActive: true,
    },
    outBuf,
  );
  assert.equal(kameokaVol, outBuf, 'computeValleyMistParams must reuse caller out object when provided');
  assert.ok(Math.abs(kameokaVol.density - kameokaDawn.density * 0.5) < 1e-6);

  // 10. Non-finite inputs never produce NaN
  const bad = computeValleyMistParams({
    sunAltDeg: NaN,
    minutesJst: Infinity,
    wetness: NaN,
    rainIntensity: -Infinity,
    fogDensity: NaN,
    autumn: NaN,
    spring: NaN,
    snow: NaN,
    inKansai: false,
    camWx: NaN,
    camWz: NaN,
    groundUnderCamY: NaN,
    explicitFog: false,
  });
  assert.ok(
    Number.isFinite(bad.density) &&
      Number.isFinite(bad.baseY) &&
      Number.isFinite(bad.scaleH) &&
      Number.isFinite(bad.seaSuppress) &&
      Number.isFinite(bad.warmGlow),
  );
});

test('computeValleyMistColor stays balanced, warm at dawn, dark blue-slate at night, and never clips HDR white', () => {
  const out = new THREE.Color();
  computeValleyMistColor(
    new THREE.Color(0.95, 0.56, 0.34),
    new THREE.Color(0.9, 0.48, 0.24),
    new THREE.Color(2.1, 1.2, 0.7),
    0.05,
    0.92,
    out,
  );
  assert.ok(out.r > out.b, 'dawn mist should read warmer than blue');
  assert.ok(Math.max(out.r, out.g, out.b) <= 1.05, `mist HDR radiance should stay below bloom blowout, got ${out.r}`);

  computeValleyMistColor(
    new THREE.Color(0.03, 0.05, 0.14),
    new THREE.Color(0, 0, 0),
    new THREE.Color(0, 0, 0),
    1.0,
    0.0,
    out,
  );
  assert.ok(out.b > out.r, 'night mist should hold cool blue-slate tone');
  assert.ok(out.b > 0.02 && out.b < 0.25);
});

test('Wave I GLSL shaders respect WebGL2 ES 3.00 hygiene, guards, early-outs, and preserve ENV_GLSL SHA-256 contract', () => {
  // ENV_GLSL must stay untouched for legacy clouds.ts SHA-256 lock
  assert.doesNotMatch(ENV_GLSL, /uValleyMist|applyValleyMist|applySurfaceRainWeather/);
  const env = createEnv();
  assert.equal(env.uValleyMist.value.x, 0);
  assert.ok(env.uValleyMistColor.value instanceof THREE.Color);
  assert.ok(env.uValleyMistOrigin.value instanceof THREE.Vector2);

  for (const [name, src] of [
    ['VALLEY_MIST_GLSL', VALLEY_MIST_GLSL],
    ['SURFACE_WEATHER_GLSL', SURFACE_WEATHER_GLSL],
  ]) {
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(codeOnly, /\bdFd[xy]\s*\(/, `${name} must not call dFdx/dFdy inside non-uniform helpers`);
    assert.doesNotMatch(codeOnly, /\bdiscard\b/, `${name} must never discard pixels`);
    assert.doesNotMatch(codeOnly, /\bpow\s*\(/, `${name} must avoid negative-base pow() UB`);
  }

  assert.match(VALLEY_MIST_GLSL, /if \(uValleyMist\.x <= 1e-5\) return 0\.0;/);
  assert.match(VALLEY_MIST_GLSL, /float y0 = uReflectPass > 0\.5/);
  assert.match(VALLEY_MIST_GLSL, /vec3 applyValleyMistEmit\(/);
  assert.match(VALLEY_MIST_GLSL, /exp\(-min\(delta, 40\.0\)\)/);
  assert.match(VALLEY_MIST_GLSL, /#ifndef KUAS_VALLEY_MIST_ORIGIN/);

  assert.match(SURFACE_WEATHER_GLSL, /if \(uWetness <= 0\.004\) return lit;/);
  assert.match(SURFACE_WEATHER_GLSL, /uSnow \* uSnowLatScale/);
  assert.match(SURFACE_WEATHER_GLSL, /uSnowAltFloor - 40\.0/);
  assert.match(SURFACE_WEATHER_GLSL, /#ifndef KUAS_UNIFORM_WETNESS/);
  assert.match(SURFACE_WEATHER_GLSL, /if \(h2 > 1e-6/);
});

test('Wave I analytical mist and surface weathering are wired across Kyoto, Kansai, and nationwide shaders', () => {
  const wiredFiles = [
    ['src/scripts/hero/voxel/voxel-shader.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/, /shadeVoxelSurfaceSnow\(/]],
    ['src/scripts/hero/voxel/voxel-buildings.ts', [/valleyMistTransmittance\(vWorld\)/]],
    ['src/scripts/hero/voxel/voxel-trees.ts', [/valleyMistTransmittance\(vWorld\)/, /shadeVoxelSurfaceSnow\(/]],
    ['src/scripts/hero/voxel/voxel-tree-impostor.ts', [/applySurfaceRainWeather\(lit, dryAlb, n, surfPos, sh, sCov\)/, /applyValleyMist\(/, /valleyMistTransmittance\(surfPos\)/]],
    ['src/scripts/hero/voxel/voxel-terrain.ts', [/vec3 dryCol = col;/, /applySurfaceRainWeather\(dryCol,/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/terrain.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/regional-ground.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/regional-city.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/nationwide-ground.ts', [/vec3 dryAlbedo = albedo;/, /applySurfaceRainWeather\(lit, dryAlbedo,/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/nationwide-city.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(lit, emit, vWorld\), emit, vWorld\)/, /applyValleyMistEmit\(applyHaze\(col, emit, vWorld\), emit, vWorld\)/]],
    ['src/scripts/hero/nationwide-horizon-city.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/buildings.ts', [/applySnowShading\(/, /applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/building-details.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/campus.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/bridges.ts', [/applySurfaceRainWeather\(/, /applyValleyMistEmit\(applyHaze\(/]],
    ['src/scripts/hero/trees.ts', [/applySurfaceRainWeather\(col, dryAlb, n, vWorld, sh, treeSnowCov\)/, /applyValleyMist\(applyHaze\(/]],
    ['src/scripts/hero/water.ts', [/applyValleyMist\(applyHaze\(/]],
    ['src/scripts/hero/water-reflection.ts', [/reflWeatherChanged/, /lastReflMistDensity/, /lastReflWetness/]],
    ['src/scripts/hero/scene.ts', [/computeValleyMistParams/, /computeValleyMistColor/, /oxScaled = renderOrigin\.ox \* renderOrigin\.sx/]],
  ];

  for (const [relPath, patterns] of wiredFiles) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    for (const pattern of patterns) {
      assert.match(src, pattern, `${relPath} missing expected Wave I wiring: ${pattern}`);
    }
  }
});
