import test from 'node:test';
import assert from 'node:assert/strict';
import { SceneAsset } from '../src/scripts/studio/scene-asset.ts';

test('a challenge can retry the same failed asset without rebuilding a successful one', async () => {
  const calls = [];
  const asset = new SceneAsset(id => {
    calls.push(id);
    return calls.length === 2 ? Promise.reject(new Error('temporarily unavailable')) : Promise.resolve();
  }, 'bust');
  await asset.ready;
  const first = asset.select('horse');
  assert.equal(asset.select('horse'), first);
  await assert.rejects(first, /temporarily unavailable/);
  const retry = asset.select('horse');
  await retry;
  assert.equal(asset.select('horse'), retry);
  assert.deepEqual(calls, ['bust', 'horse', 'horse']);
});

test('a late failure cannot invalidate a newer selection', async () => {
  const previous = Promise.withResolvers();
  const asset = new SceneAsset(id => id === 'autumn' ? previous.promise : Promise.resolve(), 'autumn');
  const current = asset.select('stars');
  await current;
  previous.reject(new Error('old request'));
  await assert.rejects(previous.promise);
  assert.equal(asset.select('stars'), current);
});
