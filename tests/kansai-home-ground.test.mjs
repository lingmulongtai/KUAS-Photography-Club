import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {MAP_PLACES} from '../src/data/kansai-outings.ts';
import {toLocal} from '../src/scripts/hero/geo.ts';
import {decodeTreeCover} from '../src/scripts/hero/tree-cover.ts';

const asset=(name)=>readFileSync(new URL('../public/'+name,import.meta.url));
const {grid,patches}=JSON.parse(asset('kyoto/kansai/ground.json'));
const inside=({x,z},[w,n,e,s])=>x>=w && x<=e && z>=n && z<=s;

test('the home terrain encloses all five surveyed boundaries, including detached islands',()=>{
  const {features}=JSON.parse(asset('kansai/prefectures.json'));
  assert.deepEqual(features.map(f=>f.properties.code).sort(),['25','26','27','28','29']);
  for(const feature of features){
    for(const polygon of feature.geometry.coordinates)for(const [lon,lat] of polygon[0]){
      assert.ok(inside(toLocal(lat,lon),grid.box),feature.properties.name);
    }
  }
  for(const place of MAP_PLACES)assert.ok(patches.some(p=>inside(toLocal(place.lat,place.lon),p.box)),place.id);
  assert.equal(gunzipSync(asset('kyoto/'+grid.file)).length,2*grid.nx*grid.nz);
});

test('the seasonal forest samples the lake, Awaji, northern Kyoto and the southern Nara mountains',()=>{
  const cover=decodeTreeCover(gunzipSync(asset('kyoto/kansai/canopy.bin')));
  function density(lat,lon){
    const p=toLocal(lat,lon);
    assert.ok(inside(p,cover.box));
    const x=Math.floor((p.x-cover.box[0])*cover.width/(cover.box[2]-cover.box[0]));
    const z=Math.floor((p.z-cover.box[1])*cover.height/(cover.box[3]-cover.box[1]));
    return cover.cells[z*cover.width+x];
  }
  assert.equal(density(35.29,136.10),0);
  for(const [lat,lon] of [[34.429,134.885],[35.72,135.20],[33.97,135.86]])assert.ok(density(lat,lon)>8);
});

test('the Kobe and Nara city and park photographs cover the foreground at distinct survey scales',()=>{
  const districts=JSON.parse(asset('kyoto/kansai/districts/index.json'));
  for(const [wide,close,lat,lon] of [['kobe','kobe-port',34.6826,135.1867],['nara','nara-park',34.689,135.8399]]){
    const city=districts.find(d=>d.id===wide),detail=districts.find(d=>d.id===close),p=toLocal(lat,lon);
    assert.ok(inside(p,city.box)&&inside(p,detail.box));
    assert.ok(detail.zoom>=city.zoom+2);
    assert.equal(city.grid.step,40);
    assert.equal(gunzipSync(asset('kyoto/'+city.grid.file)).length,city.grid.nx*city.grid.nz*2);
    for(const d of [city,detail])assert.equal(asset('kyoto/'+d.file).toString('ascii',8,12),'WEBP');
  }
});

test('regional ground uses orthophoto-driven organic night lights, tone-matched district overlays, and live Kyoto bounds sync without 240 m waffle grids',()=>{
  const groundSrc=readFileSync(new URL('../src/scripts/hero/regional-ground.ts',import.meta.url),'utf8');
  const citySrc=readFileSync(new URL('../src/scripts/hero/regional-city.ts',import.meta.url),'utf8');

  // Artificial 240 m axis-aligned waffle grid must never return.
  assert.doesNotMatch(groundSrc,/fract\(p\.[xy]\/240\./);
  assert.doesNotMatch(groundSrc,/\barterial[XZ]\b/);

  // Organic orthophoto-driven road/urban extraction, canopy forest exclusion, and Uji/Otsu/Kusatsu hubs.
  assert.match(groundSrc,/orthophotoRoadContrast\(/);
  assert.match(groundSrc,/mappedForest/);
  assert.match(groundSrc,/ujiHub/);
  assert.match(groundSrc,/otsuHub/);
  assert.match(groundSrc,/kusatsuHub/);

  // Harmonized district/inset overlays and live uKyotoBox synchronization prevent Uji/Otsu seams.
  assert.match(groundSrc,/overlayMatched\(photo\.rgb,uDistrict,uDistrictBox/);
  assert.match(groundSrc,/overlayMatched\(photo\.rgb,uInset,uInsetBox/);
  assert.match(groundSrc,/syncKyotoBox\(\)/);
  assert.match(groundSrc,/altitude>1400/);

  // Regional city scales border margin with detailRadius and extends high-altitude forward skyline reach.
  assert.match(citySrc,/budget\.detailRadius\*540/);
  assert.match(citySrc,/forwardSkyExtra/);

  // FXC compile-time guardrails: single shared fadeHorizon([applyValleyMist(]applyHaze(...))) exit (never duplicated in renderSea),
  // zero extra cloudShadow(wp) call inside renderSea, native 40 m canopy bitmask, and mounted-patch tracking.
  const hazeExits = groundSrc.match(/fadeHorizon\((?:applyValleyMist(?:Emit)?\()?applyHaze\(/g) ?? [];
  assert.equal(hazeExits.length, 1, `expected single shared fadeHorizon(applyHaze(...)) exit, got ${hazeExits.length}`);
  assert.doesNotMatch(groundSrc, /float csh=cloudShadow\(wp\);/);
  assert.match(groundSrc, /canopyPresentBits/);
  assert.match(groundSrc, /isPatchMounted/);
});
