import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { buildSync } from 'esbuild';
import * as THREE from 'three';

function loadSnowModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { ENV_GLSL } from './src/scripts/hero/env.ts';
        export { discreteLaplacianCurvature } from './src/scripts/hero/regional-ground.ts';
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
  new Function('require', 'module', 'exports', compiled)((id) => (id === 'three' ? THREE : require(id)), mod, mod.exports);
  return mod.exports;
}

const { ENV_GLSL, discreteLaplacianCurvature } = loadSnowModules();
const terrainSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/terrain.ts'), 'utf8');
const regionalSrc = readFileSync(path.resolve(process.cwd(), 'src/scripts/hero/regional-ground.ts'), 'utf8');

test('discreteLaplacianCurvature normalizes non-uniform grid spacings in metres^-1 and clamps to [-1, 1]', () => {
  const quad = (dx, dz, k = 0.0005) => k * (dx * dx + dz * dz);
  const c200 = discreteLaplacianCurvature(0, quad(-200, 0), quad(200, 0), quad(0, -200), quad(0, 200), 200, 200, 200, 200);
  const c40 = discreteLaplacianCurvature(0, quad(-40, 0), quad(40, 0), quad(0, -40), quad(0, 40), 40, 40, 40, 40);
  const c25 = discreteLaplacianCurvature(0, quad(-25, 0), quad(25, 0), quad(0, -25), quad(0, 25), 25, 25, 25, 25);
  const cAsym = discreteLaplacianCurvature(0, quad(-5, 0), quad(195, 0), quad(0, -195), quad(0, 5), 5, 195, 195, 5);

  assert.ok(c200 > 0.3 && c200 < 0.35);
  assert.ok(Math.abs(c200 - c40) < 1e-6);
  assert.ok(Math.abs(c200 - c25) < 1e-6);
  assert.ok(Math.abs(c200 - cAsym) < 1e-6);

  // Linear slope on asymmetric grid stays zero.
  const slope = (x, z) => 0.12 * x - 0.08 * z + 15;
  assert.ok(Math.abs(discreteLaplacianCurvature(slope(0, 0), slope(-5, 0), slope(195, 0), slope(0, -195), slope(0, 5), 5, 195, 195, 5)) < 1e-9);

  // Ridges are negative and clamp cleanly.
  assert.ok(discreteLaplacianCurvature(30, 10, 10, 10, 10, 40, 40, 40, 40) < 0);
  assert.equal(discreteLaplacianCurvature(0, 100, 100, 100, 100, 5, 5, 5, 5), 1);
  assert.equal(discreteLaplacianCurvature(100, 0, 0, 0, 0, 5, 5, 5, 5), -1);
});

test('ENV_GLSL, terrain.ts, and regional-ground.ts use single-pass curvature snow shading', () => {
  assert.match(ENV_GLSL, /float\s+snowCoverFrom\s*\(/);
  assert.match(ENV_GLSL, /float\s+snowCoverAt\s*\(/);
  assert.match(ENV_GLSL, /vec3\s+snowMixAlbedo\s*\(/);
  assert.match(ENV_GLSL, /vec3\s+seasonalSurfaceCurved\s*\(/);
  assert.match(ENV_GLSL, /vec3\s+applySnowShading\s*\(/);
  assert.match(ENV_GLSL, /vec3\s+seasonalSurface\s*\(\s*vec3\s+albedo\s*,\s*vec3\s+n\s*,\s*vec3\s+wp\s*\)\s*\{\s*if\s*\(\s*uSnow\s*<=\s*\.001\s*\)\s*return albedo;[\s\S]*?vnoise\(/);

  const terrainSnowBlock = terrainSrc.match(/if\s*\(\s*uSnow\s*>\s*\.001\s*\)\s*\{([\s\S]*?)\}/);
  assert.ok(terrainSnowBlock, 'terrain.ts must guard curvature sampling with uSnow > .001');
  assert.match(terrainSnowBlock[1], /textureLod\s*\(\s*uNormalFar\s*,/);
  assert.match(terrainSnowBlock[1], /snowCoverAt\s*\(/);
  assert.match(terrainSnowBlock[1], /snowMixAlbedo\s*\(/);
  assert.doesNotMatch(terrainSrc, /seasonalSurfaceCurved/);
  assert.match(terrainSrc, /applySnowShading\s*\(/);

  assert.match(regionalSrc, /attribute float aCurvature;/);
  assert.match(regionalSrc, /varying float vCurvature;/);
  assert.match(regionalSrc, /snowCoverAt\s*\(/);
  assert.match(regionalSrc, /snowMixAlbedo\s*\(/);
  assert.doesNotMatch(regionalSrc, /seasonalSurfaceCurved/);
  assert.match(regionalSrc, /applySnowShading\s*\(/);
});
