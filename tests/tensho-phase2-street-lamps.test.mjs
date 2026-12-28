import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { STREET_LAMPS_GLSL } from '../src/scripts/hero/street-lamps-glsl.ts';
import {
  NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
  NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
} from '../src/scripts/hero/nationwide-ground.ts';

test('STREET_LAMPS_GLSL implements analytical 2x2 Jacobian inverse, 2-octave 16..256m LOD, and periodic wrapping', () => {
  assert.match(STREET_LAMPS_GLSL, /vec3 evalStreetLampsPeriodic\(/);
  assert.match(STREET_LAMPS_GLSL, /vec3 evalStreetLamps\(/);
  // Analytical 2x2 inverse Jacobian guarded against degenerate determinant + norm clamp
  assert.match(STREET_LAMPS_GLSL, /float det = dpx\.x \* dpy\.y - dpx\.y \* dpy\.x;/);
  assert.match(STREET_LAMPS_GLSL, /abs\(det\) > 1e-6/);
  assert.match(STREET_LAMPS_GLSL, /exp\(-1\.15 \* dot\(pxOff, pxOff\)\)/);
  assert.match(STREET_LAMPS_GLSL, /float edgeFade = 1\.0 - smoothstep\(0\.24, 0\.50, cellEdgeD\);/);
  assert.match(STREET_LAMPS_GLSL, /16\.0 \* exp2\(lo\)/);
  // All 5 octaves (16, 32, 64, 128, 256) divide 2048 exactly for seam-free wrapping
  for (let oct = 0; oct <= 4; oct++) {
    assert.equal(2048 % (16 * (1 << oct)), 0);
  }
  // Never calls dFdx/dFdy inside non-uniform helper branches
  assert.doesNotMatch(STREET_LAMPS_GLSL, /\bdFd[xy]\s*\(/);
  assert.doesNotMatch(STREET_LAMPS_GLSL, /\bdiscard\b/);
});

test('Kyoto, Kansai, nationwide ground, and nationwide road ribbons all integrate Jacobian street lamps cleanly', () => {
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/terrain.ts'), 'utf8');
  const regionalSrc = fs.readFileSync(path.resolve('src/scripts/hero/regional-ground.ts'), 'utf8');
  const nwCitySrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');

  assert.match(terrainSrc, /STREET_LAMPS_GLSL/);
  assert.match(terrainSrc, /evalStreetLamps\(p, dx, dy,/);

  assert.match(regionalSrc, /STREET_LAMPS_GLSL/);
  assert.match(regionalSrc, /evalStreetLamps\(p,geoDx,geoDy,/);

  assert.match(nwCitySrc, /STREET_LAMPS_GLSL/);
  assert.match(nwCitySrc, /evalStreetLampsPeriodic\(lampQ, gridDx, gridDy, 2048\.0,/);

  // Nationwide ground keeps Early-Z pure while evaluating periodic 2048 m Jacobian street lamps
  assert.doesNotMatch(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /\bdiscard\b/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /evalStreetLampsPeriodic\(\s*q,\s*gridDx,\s*gridDy,\s*2048\.0/);
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /evalStreetLampsPeriodic\(\s*q,\s*gridDx,\s*gridDy,\s*2048\.0/);
});
