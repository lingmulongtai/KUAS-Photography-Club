import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SPOTS} from '../src/data/spots.ts';
import {ALL_PIN_PLACES,PIN_SPOT_IDS} from '../src/data/pin-spots.ts';
import {completeSpotPreviews,SPOT_SAMPLES} from '../src/data/spot-samples.ts';
test('every spot has a clearly marked preview and stable detail URL',()=>{
  const previews=completeSpotPreviews([]);
  assert.deepEqual(previews.map(t=>t.spot),SPOTS.map(s=>s.id));
  assert.ok(previews.every(t=>t.sample&&t.href===`/trips/spots/${t.spot}/`&&!t.src&&t.credit.includes('準備中')));
  assert.equal(ALL_PIN_PLACES.length,PIN_SPOT_IDS.length);
  assert.deepEqual(ALL_PIN_PLACES.map(p=>p.id),[...PIN_SPOT_IDS]);
});
test('sample trip records never replace neutral destinations',()=>{
  const sample={...SPOT_SAMPLES[0],href:'/trips/fabricated/',src:'/photos/samples/test.jpg'};
  assert.deepEqual(completeSpotPreviews([sample]),completeSpotPreviews([]));
});
test('published records replace design samples for their spot and keep regional pin records',()=>{
  const real={...SPOT_SAMPLES[0],sample:false,href:'/trips/real/'};
  const regional={spot:'kawabe-forest',title:'滋賀の自然',href:'/trips/shiga/',src:'/photos/shiga/01.jpg',alt:'森',credit:'© Ryuta',sample:false};
  const previews=completeSpotPreviews([SPOT_SAMPLES[0],real,regional]);
  assert.deepEqual(previews.filter(t=>t.spot===real.spot),[real]);
  assert.deepEqual(previews.filter(t=>t.spot==='kawabe-forest'),[regional]);
  assert.equal(new Set(previews.map(t=>t.spot)).size,SPOTS.length+1);
});
