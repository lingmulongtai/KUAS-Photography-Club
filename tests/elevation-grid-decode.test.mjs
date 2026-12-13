import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeElevationGrid } from '../src/scripts/hero/data.ts';

function encode(deltas) {
  const bytes = new Uint8Array(deltas.length * 2);
  for (const [i, v] of deltas.entries()) {
    bytes[i] = v & 255;
    bytes[i + deltas.length] = (v >> 8) & 255;
  }
  return bytes;
}

test('decodes both byte planes exactly, including signed limits and row deltas', async () => {
  const signed = [-32768, 32767, -54, 200, 31000, -199, 155, -155, 32767, -32768, 1, 0];
  const actual = await decodeElevationGrid(encode(signed), 4, 3);
  let row = 0;
  const expected = [];
  for (let off = 0; off < signed.length; off += 4) {
    row += signed[off];
    let v = row;
    expected.push(v / 10);
    for (const d of signed.slice(off + 1, off + 4)) expected.push((v += d) / 10);
  }
  assert.deepEqual(actual, new Float32Array(expected));
});

test('rejects an incomplete payload rather than silently inventing elevations', async () => {
  await assert.rejects(decodeElevationGrid(new Uint8Array(9), 2, 3), /Truncated elevation grid/);
});
