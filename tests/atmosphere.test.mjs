import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { buildSync } from 'esbuild';
import * as THREE from 'three';

function loadEnvAndSky() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { ENV_GLSL, createEnv } from './src/scripts/hero/env.ts';
        export { buildSkyDome } from './src/scripts/hero/sky.ts';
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

const { ENV_GLSL, createEnv, buildSkyDome } = loadEnvAndSky();

test('ENV_GLSL implements physical Mie/Rayleigh scattering, Chappuis ozone, and 2-layer aerial perspective', () => {
  assert.match(ENV_GLSL, /float\s+miePhase\s*\(\s*float\s+cosA\s*,\s*float\s+g\s*\)/);
  assert.match(ENV_GLSL, /vec3\s+ozoneExt\s*=\s*exp\(/);
  assert.match(ENV_GLSL, /vec2\s+hazeOpticalDepths\s*\(\s*vec3\s+wp\s*\)/);
  assert.match(ENV_GLSL, /miePhase\s*\(\s*cosA\s*,\s*\.46\s*\)/);
  assert.match(ENV_GLSL, /miePhase\s*\(\s*cosA\s*,\s*\.84\s*\)/);

  const applyMatch = ENV_GLSL.match(/vec3\s+applyHaze\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(applyMatch, 'applyHaze function should exist in ENV_GLSL');
  assert.match(applyMatch[1], /\btauA\b/);
  assert.match(applyMatch[1], /\btauR\b/);
  assert.match(applyMatch[1], /\brayleighCol\b/);

  const trMatch = ENV_GLSL.match(/float\s+hazeTransmittance\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(trMatch, 'hazeTransmittance function should exist in ENV_GLSL');
  assert.match(trMatch[1], /\btauA\b/);
  assert.match(trMatch[1], /\btauR\b/);
});

test('ENV_GLSL has no inverted numeric smoothstep bounds (edge0 >= edge1)', () => {
  const re = /smoothstep\s*\(\s*([-+]?(?:\d+\.?\d*|\.\d+))\s*,\s*([-+]?(?:\d+\.?\d*|\.\d+))\s*,/g;
  for (const m of ENV_GLSL.matchAll(re)) {
    const edge0 = Number(m[1]);
    const edge1 = Number(m[2]);
    assert.ok(edge0 < edge1, `Inverted smoothstep detected: smoothstep(${m[1]}, ${m[2]}, ...)`);
  }
});

test('sky dome compiles cleanly with physical ENV_GLSL', () => {
  const env = createEnv();
  const dome = buildSkyDome(env);
  const frag = dome.mesh.material.fragmentShader;
  assert.ok(frag.includes('skyBackground(dir)'));
  assert.ok(frag.includes('miePhase'));
});
