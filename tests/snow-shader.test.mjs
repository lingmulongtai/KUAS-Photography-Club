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

test('discreteLaplacianCurvature identifies valleys, planes, ridges, and clamps to [-1, 1]', () => {
  assert.ok(discreteLaplacianCurvature(10, 24, 24, 24, 24) > 0, 'concave valley should have positive curvature');
  assert.equal(discreteLaplacianCurvature(15, 10, 20, 5, 25), 0, 'planar slope should have zero curvature');
  assert.ok(discreteLaplacianCurvature(30, 10, 10, 10, 10) < 0, 'convex ridge should have negative curvature');
  assert.equal(discreteLaplacianCurvature(0, 100, 100, 100, 100), 1);
  assert.equal(discreteLaplacianCurvature(100, 0, 0, 0, 0), -1);
});

test('ENV_GLSL, terrain.ts, and regional-ground.ts wire physical snow cover, curvature, blue shade, and sheen', () => {
  assert.match(ENV_GLSL, /float\s+snowCoverFrom\s*\(/);
  assert.match(ENV_GLSL, /float\s+snowCoverAt\s*\(/);
  assert.match(ENV_GLSL, /vec3\s+seasonalSurfaceCurved\s*\(/);
  assert.match(ENV_GLSL, /vec3\s+applySnowShading\s*\(/);
  assert.match(ENV_GLSL, /vec3\s+seasonalSurface\s*\(\s*vec3\s+albedo\s*,\s*vec3\s+n\s*,\s*vec3\s+wp\s*\)\s*\{\s*if\s*\(\s*uSnow\s*<=\s*\.001\s*\)\s*return albedo;[\s\S]*?vnoise\(/);

  const terrainSnowBlock = terrainSrc.match(/if\s*\(\s*uSnow\s*>\s*\.001\s*\)\s*\{([\s\S]*?)\}/);
  assert.ok(terrainSnowBlock, 'terrain.ts must guard curvature sampling with uSnow > .001');
  assert.match(terrainSnowBlock[1], /textureLod\s*\(\s*uNormalFar\s*,/);
  assert.match(terrainSnowBlock[1], /snowCoverAt\s*\(/);
  assert.match(terrainSnowBlock[1], /seasonalSurfaceCurved\s*\(/);
  assert.match(terrainSrc, /applySnowShading\s*\(/);

  assert.match(regionalSrc, /attribute float aCurvature;/);
  assert.match(regionalSrc, /varying float vCurvature;/);
  assert.match(regionalSrc, /seasonalSurfaceCurved\s*\(/);
  assert.match(regionalSrc, /applySnowShading\s*\(/);
});
