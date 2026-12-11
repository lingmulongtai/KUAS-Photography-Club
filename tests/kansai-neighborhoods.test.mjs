import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {lonLat,tileXY} from '../src/scripts/kansai/coordinates.ts';
import {landmarkClearings} from '../src/scripts/hero/landmark-clearings.ts';
import {toLocal} from '../src/scripts/hero/geo.ts';

const root=new URL('../public/kansai/neighborhoods/',import.meta.url);
test('distant roofs include the Uji corridor, both Biwa shores, Kobe and Nara',()=>{
  const {tiles,profiled}=JSON.parse(readFileSync(new URL('index.json',root)));
  for(const [lon,lat] of [[135.81,34.88],[135.86,35.01],[135.93,35.02],[135.19,34.69],[135.82,34.68]]){
    const [x,y]=tileXY(lon,lat,12).map(Math.floor);
    const n=tiles[x+'/'+y];
    assert.ok(n>100,'inhabited district '+[lon,lat]);
    const bytes=gunzipSync(readFileSync(new URL(x+'-'+y+'.bin.gz',root)));
    const stride=profiled.includes(x+'/'+y)?10:8;
    assert.equal(bytes.length,n*stride);
    for(let i=0;i<bytes.length;i+=stride){
      assert.ok(Math.min(bytes[i+4],bytes[i+5])>=2 && Math.max(bytes[i+4],bytes[i+5])>=3 && bytes[i+6]>=3);
    }
  }
});

test('surveyed houses under modelled landmarks are skipped, such as the Golden Pavilion',()=>{
  const source=readFileSync(new URL('../src/scripts/hero/regional-neighborhoods.ts',import.meta.url),'utf8');
  assert.match(source,/if\(modelled\(x,z\)\)continue;/);
  assert.match(source,/!SURVEY_DISTRICTS\.has\(r\.id\)/,'survey districts keep their houses as the far LOD');
  const catalogue=JSON.parse(readFileSync(new URL('../landmarks/index.json',root)));
  const pavilion=catalogue.find(r=>r.id==='goldenPavilion'),at=toLocal(pavilion.lat,pavilion.lon);
  const modelled=landmarkClearings([{rings:pavilion.rings}]);
  const [tx,ty]=tileXY(pavilion.lon,pavilion.lat,12).map(Math.floor);
  const {profiled}=JSON.parse(readFileSync(new URL('index.json',root)));
  const stride=profiled.includes(tx+'/'+ty)?10:8,bytes=gunzipSync(readFileSync(new URL(tx+'-'+ty+'.bin.gz',root)));
  const overlapping=[];let skipped=0;
  for(let i=0;i<bytes.length;i+=stride){
    const [lon,lat]=lonLat(tx+bytes.readUInt16LE(i)/65535,ty+bytes.readUInt16LE(i+2)/65535,12),{x,z}=toLocal(lat,lon);
    if(modelled(x,z)){skipped++;continue;}
    if(Math.hypot(x-at.x,z-at.z)<15)overlapping.push([x,z]);
  }
  assert.deepEqual(overlapping,[]);
  assert.ok(skipped<=1,'only the pavilion itself is dropped, not its neighbours');
});
