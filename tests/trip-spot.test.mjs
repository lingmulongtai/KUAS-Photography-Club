import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { tripMarkdown, appendPhotos, cleanSpot } from '../src/lib/admin/content.ts';

const photo = { name:'01.jpg', alt:'鴨川の夜景', by:'写真部' };
const trip = {slug:'test-trip', title:'夜の撮影会',date:'2026-10-14',place:'河原町',summary:'川沿いを歩きました。',body:'本文',photos:[photo]};
const front = (md) => parse(md.split('---')[1]);
test('new trips serialize only recognized optional place pins', () => {
  assert.equal(front(tripMarkdown(trip)).spot, undefined);
  assert.equal(front(tripMarkdown({...trip,spot:'kawaramachi'})).spot, 'kawaramachi');
  assert.equal(front(tripMarkdown({...trip,spot:'biwako-fireworks'})).spot, 'biwako-fireworks');
  assert.equal(front(tripMarkdown({...trip,spot:'kawabe-forest'})).spot, 'kawabe-forest');
  assert.throws(() => tripMarkdown({...trip,spot:'<script>'}), /ピン/);
  assert.throws(() => cleanSpot({id:'gion'}), /ピン/);
});
test('adding photos preserves a pin unless explicitly changed or cleared', () => {
  const md = tripMarkdown({...trip,spot:'gion'});
  const added = {...photo,name:'02.jpg'};
  assert.equal(front(appendPhotos(md,trip.slug,[added])).spot, 'gion');
  const changed = appendPhotos(md,trip.slug,[],'kawaramachi');
  assert.equal(front(changed).spot, 'kawaramachi');
  assert.equal(front(changed).photos.length, 1);
  assert.ok(changed.endsWith('本文\n'));
  assert.equal(front(appendPhotos(md,trip.slug,[],null)).spot, undefined);
  assert.throws(() => appendPhotos(md,trip.slug,[],'missing'), /ピン/);
});
test('new trips and appended admin photos omit Unsplash free-use flag while preserving existing tags', () => {
  const created = front(tripMarkdown({ ...trip, photos: [{ ...photo, unsplash: 'https://unsplash.com/photos/should-ignore' }] }));
  assert.equal(created.photos[0].unsplash, undefined);
  const existingMd = `---\ntitle: 既存ロール\ndate: 2025-11-24\nplace: 京都\nsummary: 記録\nphotos:\n  - src: /photos/test-trip/01.jpg\n    alt: 既存の紅葉\n    by: Ryuta\n    unsplash: https://unsplash.com/photos/Dte5NvgjbYY\n---\n\n本文\n`;
  const updated = front(appendPhotos(existingMd, 'test-trip', [{ name: '02.jpg', alt: '今後追加する部員写真', by: '部員A' }]));
  assert.equal(updated.photos.length, 2);
  assert.equal(updated.photos[0].unsplash, 'https://unsplash.com/photos/Dte5NvgjbYY');
  assert.equal(updated.photos[1].unsplash, undefined);
});
