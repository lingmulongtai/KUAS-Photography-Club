import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeroAssetHandoff } from '../src/scripts/hero/startup-assets.ts';

test('startup requests begin before the renderer arrives and are consumed once', async () => {
  const calls = [];
  const requests = new Map();
  const handoff = createHeroAssetHandoff((url, init, attempts) => {
    calls.push({ url, init, attempts });
    return new Promise(resolve => requests.set(url, resolve));
  });
  handoff.prime();
  handoff.prime();
  assert.deepEqual(calls.map(c => c.url), [
    '/kyoto/terrain.json', '/kyoto/buildings.json', '/kyoto/buildings.bin',
  ]);
  const bin = handoff.take('/kyoto/buildings.bin');
  assert.equal(calls.length, 3);
  requests.get('/kyoto/buildings.bin')(new Response('building geometry'));
  assert.equal(await (await bin).text(), 'building geometry');
  const next = handoff.take('/kyoto/buildings.bin', { priority: 'low' });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.at(-1).init, { priority: 'low' });
  requests.get('/kyoto/buildings.bin')(new Response('subsequent request'));
  assert.equal(await (await next).text(), 'subsequent request');
});

test('failed speculation returns to the normal load and retry policy', async () => {
  const calls = [];
  const handoff = createHeroAssetHandoff(async (url, init, attempts) => {
    calls.push({ url, init, attempts });
    if (attempts === 1 && url.endsWith('terrain.json')) throw new TypeError('offline');
    if (attempts === 1) return new Response(null, { status: 503 });
    return new Response('ok');
  });
  handoff.prime();
  for (const file of ['terrain.json', 'buildings.json']) {
    assert.equal(await (await handoff.take('/kyoto/' + file)).text(), 'ok');
    assert.equal(calls.at(-1).attempts, undefined);
  }
  handoff.clear();
  assert.equal(calls[2].init.signal.aborted, true);
  assert.equal(calls[0].init.signal.aborted, false);
  assert.equal(await (await handoff.take('/kyoto/buildings.bin')).text(), 'ok');
  assert.equal(calls.at(-1).attempts, undefined);
});
