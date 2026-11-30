import {test} from 'node:test';
import assert from 'node:assert/strict';
import {addToCalendarUrl} from '../src/lib/calendar-link.ts';

const params=url=>Object.fromEntries(new URL(url).searchParams);
test('a timed event keeps its Kyoto start and end',()=>{
  const p=params(addToCalendarUrl({date:'2026-11-21',title:'定例ミーティング',time:'18:00–20:00',place:'S306'},'KUAS Photography Club'));
  assert.equal(p.action,'TEMPLATE');assert.equal(p.text,'定例ミーティング');
  assert.equal(p.dates,'20261121T180000/20261121T200000');assert.equal(p.ctz,'Asia/Tokyo');
  assert.equal(p.location,'S306');assert.equal(p.details,'KUAS Photography Club');
});
test('a start time alone gets an hour even across midnight or New Year',()=>{
  assert.equal(params(addToCalendarUrl({date:'2026-11-21',title:'x',time:'9:30'})).dates,'20261121T093000/20261121T103000');
  assert.equal(params(addToCalendarUrl({date:'2026-12-31',title:'x',time:'23:30'})).dates,'20261231T233000/20270101T003000');
});

test('overnight outings link to the complete timed event from either occupied day',()=>{
  for (const date of ['2026-11-21','2026-11-22']) {
    const p=params(addToCalendarUrl({date,title:'Night walk',time:'2026-11-21 23:00 – 2026-11-22 02:15'}));
    assert.equal(p.dates,'20261121T230000/20261122T021500');assert.equal(p.ctz,'Asia/Tokyo');
  }
  assert.equal(params(addToCalendarUrl({date:'2026-12-31',title:'x',time:'22:45-1:15'})).dates,'20261231T224500/20270101T011500');
});

test('all-day events and unrecognized times keep their calendar date',()=>{
  for(const time of [undefined,'TBD','29:00','10:75']) {
    const p=params(addToCalendarUrl({date:'2026-12-31',title:'x',time}));
    assert.equal(p.dates,'20261231/20270101');assert.equal(p.ctz,undefined);
  }
});
