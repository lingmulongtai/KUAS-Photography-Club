import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nightLookFor, surfaceRole } from '../src/scripts/hero/landmark-night.ts';

test('landmark materials are read as glazing, wall or dark surface by name', () => {
  for (const name of ['Windows', 'Glass', 'Glazing', 'Vertical glass', 'Window']) assert.equal(surfaceRole(name), 2, name);
  for (const name of ['Roof', 'GSI roof imagery', 'Surveyed roof tiles', 'Glazed lower eaves', 'Zinc', 'Planting', 'Water',
    'Leaves', 'Lilies', 'Trunks', 'Floor', 'Patinated bell']) assert.equal(surfaceRole(name), 0, name);
  for (const name of ['Walls', 'Cladding', 'Lime plaster', 'Mullions', 'Weathered timber', 'Interior']) assert.equal(surfaceRole(name), 1, name);
  assert.equal(surfaceRole(''), 3, 'a model in one unnamed material');
});

test('museums and glasshouses keep opening hours; only self-lit structures glow all over', () => {
  for (const id of ['biwa-museum', 'lotus-pavilion', 'kitayama-conservatory']) {
    const look = nightLookFor(id);
    assert.equal(look.rooms?.schedule, 'hall', id);
    assert.equal(look.glow, undefined, id);
  }
  assert.equal(nightLookFor('kobe-harbor-hotel').rooms?.schedule, 'home');
  const index = JSON.parse(readFileSync('public/kansai/landmarks/index.json', 'utf8'));
  const glowing = index.map(r => r.id).filter(id => nightLookFor(id).glow);
  assert.deepEqual(glowing, ['kobe-port-tower']);
});
