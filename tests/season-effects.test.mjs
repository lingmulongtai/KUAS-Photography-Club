import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEnv } from '../src/scripts/hero/env.ts';
import { buildSnow } from '../src/scripts/hero/season-effects.ts';

const fract = (x) => x - Math.floor(x);
const mod = (x, y) => x - y * Math.floor(x / y);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

function evalSnowVertex(pos, cameraPos, time) {
  const nearTier = fract(pos[1] * 17.3 + pos[2] * 43.9) < 0.36;
  const box = nearTier ? [220, 160, 220] : [860, 440, 860];
  const h1 = fract(pos[0] * 91.7 + pos[2] * 37.3);
  const h2 = fract(pos[1] * 53.1 + pos[0] * 19.9);
  const fallSpeed = 3.4 + (6.2 - 3.4) * h2;
  const phase = time * (0.65 + h1 * 0.55) + h2 * 6.2831853;
  const amp = 2.2 + (4.6 - 2.2) * h1;
  const flutter = [Math.sin(phase) * amp, 0, Math.cos(phase * 0.83 + 1.1) * amp];
  const wind = [1.55 * time, -fallSpeed * time, 0.45 * time];
  const rel = [0, 1, 2].map((i) => {
    const seed = pos[i] * box[i] + wind[i] + flutter[i];
    return mod(seed - cameraPos[i] + 0.5 * box[i], box[i]) - 0.5 * box[i];
  });
  const world = [cameraPos[0] + rel[0], cameraPos[1] + rel[1], cameraPos[2] + rel[2]];
  const maxEdge = Math.max(...rel.map((r, i) => Math.abs(r) / (0.5 * box[i])));
  const boxFade = 1 - smoothstep(0.72, 1, maxEdge);
  return { world, box, rel, boxFade, maxEdge };
}

test('buildSnow builds a world-locked two-tier toroidal particle volume', () => {
  const env = createEnv();
  const hi = buildSnow(env, 1);
  const lo = buildSnow(env, 0.55);

  assert.equal(hi.points.geometry.getAttribute('position').count, 3200);
  assert.equal(lo.points.geometry.getAttribute('position').count, 1400);
  assert.equal(hi.points.frustumCulled, false);
  assert.equal(hi.points.material.depthWrite, false);
  assert.equal(hi.points.material.depthTest, true);
  assert.equal(hi.points.material.transparent, true);

  const vs = hi.points.material.vertexShader;
  assert.match(vs, /mod\(worldSeed\s*-\s*cameraPosition\s*\+\s*\.5\s*\*\s*box,\s*box\)\s*-\s*\.5\s*\*\s*box/);
  assert.match(vs, /float boxFade\s*=\s*1\.\s*-\s*smoothstep\(/);

  hi.points.geometry.dispose();
  hi.points.material.dispose();
  lo.points.geometry.dispose();
  lo.points.material.dispose();
});

test('snowflakes keep exact 3D world coordinates when the camera moves and fade cleanly before wrapping', () => {
  const env = createEnv();
  const { points } = buildSnow(env, 1);
  const attr = points.geometry.getAttribute('position');
  const camA = [100, 260, -200];
  const camB = [115, 264, -220];
  const time = 42.5;

  let stayedFixed = 0;
  let fadedOnWrap = 0;
  for (let i = 0; i < attr.count; i++) {
    const pos = [attr.getX(i), attr.getY(i), attr.getZ(i)];
    const a = evalSnowVertex(pos, camA, time);
    const b = evalSnowVertex(pos, camB, time);
    const shifted =
      Math.abs(a.world[0] - b.world[0]) > 1e-5 ||
      Math.abs(a.world[1] - b.world[1]) > 1e-5 ||
      Math.abs(a.world[2] - b.world[2]) > 1e-5;
    if (!shifted) {
      stayedFixed++;
    } else {
      // Only flakes crossing the periodic boundary wrap, and one side is faded near the box border.
      const crossed =
        Math.abs(Math.abs(a.world[0] - b.world[0]) - a.box[0]) < 1e-4 ||
        Math.abs(Math.abs(a.world[1] - b.world[1]) - a.box[1]) < 1e-4 ||
        Math.abs(Math.abs(a.world[2] - b.world[2]) - a.box[2]) < 1e-4;
      assert.ok(crossed, 'unexpected non-periodic world shift when camera moved');
      if (a.maxEdge >= 0.72 || b.maxEdge >= 0.72) fadedOnWrap++;
      assert.ok(a.maxEdge >= 0.72 || b.maxEdge >= 0.72, 'wrapped flake was not inside smooth boundary fade');
    }
  }

  assert.ok(stayedFixed > 2000, `expected most flakes fixed in world space, got ${stayedFixed}`);
  assert.ok(fadedOnWrap > 0, 'expected some boundary flakes to wrap through the smooth fade zone');

  const seamSample = evalSnowVertex([0, 0.5, 0.5], [0, 200, 0], 0);
  const seamCamX = seamSample.world[0] + 0.5 * seamSample.box[0];
  const exactEdge = evalSnowVertex([0, 0.5, 0.5], [seamCamX, 200, 0], 0);
  assert.ok(seamSample.boxFade >= 0 && seamSample.boxFade <= 1);
  assert.ok(exactEdge.boxFade <= 1e-6, `flake on wrap seam must fade to zero, got ${exactEdge.boxFade}`);

  points.geometry.dispose();
  points.material.dispose();
});
