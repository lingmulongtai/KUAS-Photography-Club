import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { STREET_LAMPS_GLSL } from '../src/scripts/hero/street-lamps-glsl.ts';
import {
  NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER,
  NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER,
} from '../src/scripts/hero/nationwide-ground.ts';

test('STREET_LAMPS_GLSL renders continuous zero-dot periodic urban radiance without Cartesian dot grids', () => {
  assert.match(STREET_LAMPS_GLSL, /vec3 evalStreetLampsPeriodic\(/);
  assert.match(STREET_LAMPS_GLSL, /vec3 evalStreetLamps\(/);
  assert.match(STREET_LAMPS_GLSL, /float streetGlowNoise\(vec2 p, float per\)/);
  // Zero Cartesian pinpoint polka-dot sprites or cell-grid spacing loops
  assert.doesNotMatch(STREET_LAMPS_GLSL, /streetLampOctave/);
  assert.doesNotMatch(STREET_LAMPS_GLSL, /exp\(-1\.15 \* dot\(pxOff, pxOff\)\)/);
  assert.doesNotMatch(STREET_LAMPS_GLSL, /16\.0 \* exp2\(lo\)/);
  // Never calls dFdx/dFdy inside non-uniform helper branches and never discards
  assert.doesNotMatch(STREET_LAMPS_GLSL, /\bdFd[xy]\s*\(/);
  assert.doesNotMatch(STREET_LAMPS_GLSL, /\bdiscard\b/);
});

test('Kyoto, Kansai, nationwide ground, and nationwide road ribbons integrate zero-dot radiance and real dusk/night gating', () => {
  const terrainSrc = fs.readFileSync(path.resolve('src/scripts/hero/terrain.ts'), 'utf8');
  const regionalSrc = fs.readFileSync(path.resolve('src/scripts/hero/regional-ground.ts'), 'utf8');
  const nwCitySrc = fs.readFileSync(path.resolve('src/scripts/hero/nationwide-city.ts'), 'utf8');

  assert.match(terrainSrc, /STREET_LAMPS_GLSL/);
  assert.match(terrainSrc, /evalStreetLamps\(p, dx, dy,/);
  assert.match(terrainSrc, /float nightGroundGate = smoothstep\(\.52, \.88, uCity\);/);
  // No legacy 20 m / 58 m dot-matrix sprinkles left in terrain fallback
  assert.doesNotMatch(terrainSrc, /oLampCell=p\/20\./);
  assert.doesNotMatch(terrainSrc, /oBlkP=\(R_OBLK\*p\)\/58\./);

  assert.match(regionalSrc, /STREET_LAMPS_GLSL/);
  assert.match(regionalSrc, /evalStreetLamps\(p,geoDx,geoDy,/);
  assert.match(regionalSrc, /float nightGround=smoothstep\(\.52,\.88,uCity\);/);

  assert.match(nwCitySrc, /STREET_LAMPS_GLSL/);
  assert.match(nwCitySrc, /evalStreetLampsPeriodic\(lampQ, gridDx, gridDy, 2048\.0,/);
  assert.match(nwCitySrc, /float roadNight = smoothstep\(\.52, \.86, uCity\);/);

  // Nationwide ground keeps Early-Z pure while evaluating periodic 2048 m organic street radiance gated to blue hour/night
  assert.doesNotMatch(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /\bdiscard\b/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /float cityRamp = smoothstep\(0\.52, 0\.88, uCity\);/);
  assert.match(NATIONWIDE_GROUND_EARLYZ_FRAGMENT_SHADER, /evalStreetLampsPeriodic\(\s*q,\s*gridDx,\s*gridDy,\s*2048\.0/);
  assert.match(NATIONWIDE_GROUND_MASKED_FRAGMENT_SHADER, /evalStreetLampsPeriodic\(\s*q,\s*gridDx,\s*gridDy,\s*2048\.0/);
});
