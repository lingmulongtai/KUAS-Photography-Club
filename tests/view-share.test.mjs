import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeViewHash, encodeViewHash, isViewShareHash } from '../src/scripts/hero/view-share.ts';

test('isViewShareHash recognizes #v= only and ignores navigation hashes', () => {
  assert.equal(isViewShareHash('#v=shogunzuka'), true);
  assert.equal(isViewShareHash('#v=campus&m=campus'), true);
  assert.equal(isViewShareHash('#main'), false);
  assert.equal(isViewShareHash('#switch-language'), false);
  assert.equal(isViewShareHash(''), false);
  assert.equal(isViewShareHash('#'), false);
});

test('encodeViewHash and decodeViewHash round-trip panorama, spot, campus, and sky state', () => {
  const panoHash = encodeViewHash({
    v: 'inariRidge',
    m: 'city',
    y: -14.34,
    p: 8.67,
    z: 1.45,
    d: '2026-11-23',
    t: 1055,
    s: 'autumn',
  });
  assert.equal(panoHash, '#v=inariRidge&y=-14.3&p=8.7&z=1.45&d=2026-11-23&t=1055&s=autumn');
  assert.deepEqual(decodeViewHash(panoHash), {
    v: 'inariRidge',
    m: 'city',
    y: -14.3,
    p: 8.7,
    z: 1.45,
    d: '2026-11-23',
    t: 1055,
    s: 'autumn',
  });
  assert.deepEqual(decodeViewHash('#v=inariRidge&s=autumn&sl=1'), {
    v: 'inariRidge',
    m: 'city',
    s: 'autumn',
  });

  const spotHash = encodeViewHash({ v: 'tower', m: 'city', y: 120, p: -12 });
  assert.deepEqual(decodeViewHash(spotHash), { v: 'tower', m: 'city', y: 120, p: -12 });

  const campusHash = encodeViewHash({ v: 'campus', m: 'campus', y: 42.5, p: 15, s: 'spring' });
  assert.equal(campusHash, '#v=campus&y=42.5&p=15&s=spring');
  assert.deepEqual(decodeViewHash(campusHash), {
    v: 'campus',
    m: 'campus',
    y: 42.5,
    p: 15,
    s: 'spring',
  });
});

test('encodeViewHash and decodeViewHash round-trip free-explore pose and wrap angles', () => {
  const freeHash = encodeViewHash({
    v: 'shogunzuka',
    m: 'free',
    fp: [39620.14, 145.67, -57800.89],
    fb: 545.2,
    fk: -22.4,
    z: 0.85,
  });
  assert.equal(freeHash, '#v=shogunzuka&m=free&fp=39620.1,145.7,-57800.9&fb=-174.8&fk=-22.4&z=0.85');
  assert.deepEqual(decodeViewHash(freeHash), {
    v: 'shogunzuka',
    m: 'free',
    fp: [39620.1, 145.7, -57800.9],
    fb: -174.8,
    fk: -22.4,
    z: 0.85,
  });

  const directFree = decodeViewHash('#v=free&fp=120,85,-300&fb=90&fk=-10');
  assert.deepEqual(directFree, {
    m: 'free',
    fp: [120, 85, -300],
    fb: 90,
    fk: -10,
  });
});

test('decodeViewHash rejects invalid views and sanitizes malformed optional params', () => {
  assert.equal(decodeViewHash('#main'), null);
  assert.equal(decodeViewHash('#v=nonexistentView'), null);
  assert.equal(decodeViewHash('#v=free&fp=10,20'), null);
  assert.equal(decodeViewHash('#v=free&fp=NaN,20,30'), null);
  assert.equal(decodeViewHash('#v=free&fp=2500000,20,30'), null);

  const sanitized = decodeViewHash('#v=atago&y=NaN&p=120&z=9&d=2026-02-31&t=1500&s=monsoon&sl=0');
  assert.deepEqual(sanitized, {
    v: 'atago',
    m: 'city',
    p: 89,
    z: 3,
    t: 60,
  });

  const wrappedNeg = decodeViewHash('#v=shogunzuka&y=-190&p=-90&z=0.2&t=-30');
  assert.deepEqual(wrappedNeg, {
    v: 'shogunzuka',
    m: 'city',
    y: 170,
    p: -75,
    z: 0.7,
    t: 1410,
  });
});
