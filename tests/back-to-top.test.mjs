import { test } from 'node:test';
import assert from 'node:assert/strict';
import { glideDuration, glideEase } from '../src/scripts/back-to-top.ts';

test('the glide to the top is unhurried, bounded and never moves backwards', () => {
  assert.ok(glideDuration(100) >= 900);
  assert.equal(glideDuration(1e6), 1800);
  assert.equal(glideEase(0), 0);
  assert.equal(glideEase(1), 1);
  for (let i = 1; i <= 100; i++) assert.ok(glideEase(i / 100) >= glideEase((i - 1) / 100));
});
