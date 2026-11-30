import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openTilePack } from '../src/scripts/kansai/tile-pack.ts';

const pack = readFileSync(new URL('../public/kansai/network/27/3590-1627.bin', import.meta.url));
const span = 16;
const offset = slot => pack.readUInt32LE(slot * 4);
const tile = slot => pack.subarray(offset(slot), offset(slot + 1));
const slot = Array.from({length: span * span}, (_, i) => i).find(i =>
  i % span < span - 1 && offset(i) > 65536 && tile(i).length && tile(i + 1).length);

function partial(headers, etag = '"v1"') {
  const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
  const start = Number(first), end = Math.min(Number(last), pack.length - 1);
  return new Response(pack.subarray(start, end + 1), {
    status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${pack.length}`, ETag: etag },
  });
}

test('concurrent neighbours share a row, and every slot matches the shipped pack', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, {headers}) => {
    calls.push(headers);
    return partial(headers);
  });
  const read = await openTilePack('/pack.bin', span);
  const adjacent = await Promise.all([read(slot), read(slot + 1)]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]['If-Range'], '"v1"');
  assert.ok(tile(slot).equals(adjacent[0]) && tile(slot + 1).equals(adjacent[1]));
  for (let i = 0; i < span * span; i++) assert.ok(tile(i).equals(await read(i)), String(i));
  assert.ok(calls.length <= span + 1);
});

test('hosts serving a whole pack are read just once', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(pack));
  const read = await openTilePack('/pack.bin', span);
  assert.ok(tile(slot).equals(await read(slot)));
  assert.ok(tile(0).equals(await read(0)));
  assert.equal(fetch.mock.callCount(), 1);
});

test('a changed deployment uses its new table even for previously cached rows', async t => {
  const changed = Buffer.alloc((span * span + 1) * 4 + 1);
  for (let i = 0; i <= span * span; i++) changed.writeUInt32LE(changed.length - (i <= slot ? 1 : 0), i * 4);
  changed[changed.length - 1] = 42;
  let version = 1;
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, {headers}) =>
    version === 1 ? partial(headers) : new Response(changed));
  const read = await openTilePack('/pack.bin', span);
  assert.ok(tile(slot).equals(await read(slot)));
  version = 2;
  const later = Array.from({length: span * span}, (_, i) => i).find(i => i >= slot + span && tile(i).length);
  assert.equal((await read(later)).length, 0);
  assert.deepEqual([...await read(slot)], [42]);
  assert.equal(fetch.mock.callCount(), 3);
});

test('an outstanding old row resolves against the replacement received by a neighbouring row', async t => {
  const changed = Buffer.from(pack);
  changed[offset(slot)] ^= 255;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, {headers}) => {
    const request = ++calls;
    if (request === 2) await gate;
    return request === 3 ? new Response(changed) : partial(headers);
  });
  const read = await openTilePack('/pack.bin', span);
  const old = read(slot);
  const later = Array.from({length: span * span}, (_, i) => i).find(i => i >= slot + span && tile(i).length);
  await read(later);
  release();
  assert.equal((await old)[0], changed[offset(slot)]);
  assert.equal(calls, 3);
});

test('a weak validator uses one whole response for all outstanding rows', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, init) =>
    init ? partial(init.headers, 'W/"v1"') : new Response(pack));
  const read = await openTilePack('/pack.bin', span);
  const [a,b] = await Promise.all([read(slot), read(slot + 1)]);
  assert.ok(tile(slot).equals(a) && tile(slot + 1).equals(b));
  assert.equal(fetch.mock.callCount(), 2);
});

test('a failed row can be retried without downloading the index again', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, {headers}) => ++calls === 2 ?
    new Response(null, {status: 503}) : partial(headers));
  const read = await openTilePack('/pack.bin', span);
  await assert.rejects(read(slot), /503/);
  assert.ok(tile(slot).equals(await read(slot)));
  assert.equal(calls, 3);
});
