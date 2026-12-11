import test from 'node:test';
import assert from 'node:assert/strict';
import {CLOUD_STYLES,cloudWeather,createCloudClock,createCloudMotion,createCloudShadowMotion,createSunRayMotion} from '../src/scripts/hero/cloud-weather.ts';
const style=name=>CLOUD_STYLES.indexOf(name);
const visits=(climate,n=300)=>Array.from({length:n},(_,i)=>cloudWeather(i*7919+1,climate));
test('weather is stable per visit and each season has its own mix of cloud characters',()=>{
  assert.deepEqual(cloudWeather(41,'summer'),cloudWeather(41,'summer'));
  assert.notDeepEqual(cloudWeather(41),cloudWeather(42));
  const styles=climate=>new Set(visits(climate).map(w=>CLOUD_STYLES[w.style]));
  assert.ok(styles('summer').has('cumulonimbus'),'summer brings thunderheads');
  assert.ok(!styles('winter').has('cumulonimbus')&&!styles('spring').has('cumulonimbus'));
  assert.ok(styles('winter').has('snow')&&!styles('summer').has('snow'),'snow decks only in winter');
  for(const climate of ['spring','summer','autumn','winter'])assert.ok(styles(climate).size>=3,`${climate} varies`);
});
test('explicit cumulative time travel follows presets across midnight and reverses cleanly',()=>{
  const c=createCloudClock();assert.equal(c.step(0,0),0);
  assert.equal(c.step(2,0),120);assert.equal(c.step(1,0),60);
  assert.equal(c.step(61,0),3660);
});
test('reduced motion stops ambient drifting but permits an explicit time selection',()=>{
  const c=createCloudClock();c.step(0,0,true);
  assert.equal(c.step(0,.1,true),0);
  assert.ok(c.step(300,0,true)>17000);
});
test('normal live cloud drift stays smooth at second boundaries and counts elapsed time once',()=>{
  const c=createCloudClock();let previous=0;
  for(let frame=0;frame<180;frame++){const next=c.step(0,1/60);assert.ok(Math.abs(next-previous-1/60)<1e-10);previous=next;}
  assert.ok(Math.abs(previous-3)<1e-10);
});
test('time travel follows smoothly with bounded directional blur and comes to rest',()=>{
  const m=createCloudMotion(),wind=[.001,.0005];
  assert.deepEqual(m.step(0,0,wind),{seconds:0,blur:[0,0]});
  const first=m.step(7200,.016,wind);
  assert.ok(first.seconds>0&&first.seconds<7200);
  assert.ok(first.blur[0]>0&&first.blur[1]>0);
  assert.ok(Math.hypot(...first.blur)<=.030000001);
  const reversed=m.step(-7200,.016,wind);
  assert.ok(reversed.seconds<first.seconds);
  assert.ok(reversed.blur[0]<0&&reversed.blur[1]<0);
  let frame=reversed;
  for(let i=0;i<240;i++)frame=m.step(-7200,1/60,wind);
  assert.ok(Math.abs(frame.seconds+7200)<.001);
  assert.deepEqual(frame.blur,[0,0]);
});
test('reduced motion snaps to the requested time without blur, including after a pause',()=>{
  const m=createCloudMotion(),wind=[.001,0];m.step(0,0,wind);
  assert.deepEqual(m.step(3600,0,wind),{seconds:0,blur:[0,0]});
  assert.deepEqual(m.step(3600,.016,wind,true),{seconds:3600,blur:[0,0]});
  const resumed=m.step(3600,.016,wind);
  assert.deepEqual(resumed,{seconds:3600,blur:[0,0]});
});
test('each visit gets a sparse cloud slab with volume and its own mix of high cloud',()=>{
  const all=['spring','summer','autumn','winter'].flatMap(climate=>visits(climate,200));
  for(const w of all){
    assert.ok(w.base>=850&&w.base<=1800);
    assert.ok(w.top-w.base>=450,'the low clouds have thickness');
    assert.ok(w.top<=8500);
    assert.ok(w.cover>0&&w.cover<.65);
    assert.ok(w.clear>=.1&&w.clear<=.9);
    assert.ok(w.cirrus>=0&&w.cirrus<=1&&w.alto>=0&&w.alto<=1);
  }
  assert.ok(all.some(w=>w.cirrus>0)&&all.some(w=>w.cirrus===0));
  assert.ok(all.some(w=>w.alto>0)&&all.some(w=>w.alto===0));
  const depth=w=>w.top-w.base,of=name=>all.filter(w=>w.style===style(name));
  assert.ok(Math.min(...of('congestus').map(depth))>Math.max(...of('stratocumulus').map(depth)),'towering heads are taller than a deck');
  assert.ok(Math.min(...of('cumulonimbus').map(depth))>Math.max(...of('congestus').map(depth)),'thunderheads tower highest');
  assert.ok(Math.max(...of('snow').map(w=>w.base))<Math.min(...of('cumulus').map(w=>w.base)),'snow clouds hang low');
  // most of the sky stays open: scattered characters leave wide gaps between groups of cloud
  for(const name of ['cumulus','fair','congestus','cumulonimbus'])assert.ok(of(name).every(w=>w.clear>=.5));
});
test('clouds drift with the westerlies, from west to east',()=>{
  for(const climate of ['spring','summer','autumn','winter'])for(const w of visits(climate,100)){
    const [east,south]=w.wind;
    assert.ok(east>0,'moving east');
    assert.ok(Math.abs(Math.atan2(south,east))<=26*Math.PI/180,'within ~25° of due east');
  }
  const speed=w=>Math.hypot(...w.wind),mean=c=>visits(c,100).reduce((a,w)=>a+speed(w),0)/100;
  assert.ok(mean('winter')>mean('summer'),'the winter jet stream is faster');
});
test('cloud shadow motion keeps 1x drift sharp, lags smoothly with strong directional blur on time scrubs, and snaps on reduced motion',()=>{
  const sky=createCloudMotion(),sh=createCloudShadowMotion(),wind=[.001,.0002];
  const sunA={x:.6,y:.7,z:.387},sunB={x:-.5,y:.7,z:.51};
  sh.step(0,0,wind,sunA);sky.step(0,0,wind);
  for(let i=1;i<=30;i++){
    const f=sh.step(i/60,1/60,wind,sunA);
    assert.deepEqual(f.blur,[0,0]);
  }
  let skyMid,shMid;
  for(let i=0;i<12;i++){
    skyMid=sky.step(14400,1/60,wind);
    shMid=sh.step(14400,1/60,wind,sunB);
  }
  assert.ok(shMid.wind[0]<skyMid.seconds*wind[0]*.9,'shadow trails sky motion during a time jump');
  const mag=Math.hypot(...shMid.blur);
  assert.ok(mag>.01&&mag<=.2000001,'emits strong bounded directional blur during scrub: '+mag);
  assert.ok(shMid.sunDir[0]<sunA.x&&shMid.sunDir[0]>sunB.x,'shadow sun direction eases midway');
  let settled=shMid;
  for(let i=0;i<480;i++)settled=sh.step(14400,1/60,wind,sunB);
  assert.ok(Math.abs(settled.wind[0]-14400*wind[0])<.001);
  assert.deepEqual(settled.blur,[0,0]);
  const snapped=sh.step(28800,1/60,wind,sunA,true);
  assert.ok(Math.abs(snapped.wind[0]-28800*wind[0])<1e-9);
  assert.deepEqual(snapped.blur,[0,0]);
});
test('sun-ray time-motion tracker stays 0 at 1x and cinema rates across framerates, rises on scrubs, and settles cleanly',()=>{
  const sunAt=a=>({x:Math.cos(a),y:Math.sin(a),z:0});
  for(const dt of [1/60,1/30]){
    const m=createSunRayMotion();
    let t=0,a=.7;
    assert.equal(m.step(t,sunAt(a),0),0);
    // 1x live drift
    for(let i=0;i<30;i++){t+=dt;a+=.00007*dt;assert.equal(m.step(t,sunAt(a),dt),0);}
    // Cinema Tour max rate (4 min/s = 240 s/s, ~0.017 rad/s)
    for(let i=0;i<30;i++){t+=dt;a+=.017*dt;assert.equal(m.step(t,sunAt(a),dt),0);}
    // Active timelapse / scrub (60 min/s = 3600 s/s)
    let level=0;
    const steps=Math.round(.15/dt);
    for(let i=0;i<steps;i++){t+=3600*dt;a+=.35*dt;level=m.step(t,sunAt(a),dt);}
    assert.ok(level>.6&&level<=1,`expected fast rise on scrub (dt=${dt}): ${level}`);
    // Recovery once time settles (~1 s)
    const recoverSteps=Math.round(1/dt)+1;
    for(let i=0;i<recoverSteps;i++){t+=dt;level=m.step(t,sunAt(a),dt);}
    assert.equal(level,0);
    // Reduced motion snaps to 0 immediately
    assert.equal(m.step(t+7200,sunAt(a+.8),dt,true),0);
    // Non-finite inputs and zero sun vector never produce NaN
    const safe=m.step(Number.NaN,{x:Number.NaN,y:0,z:0},dt);
    assert.ok(Number.isFinite(safe));
    assert.ok(Number.isFinite(m.step(t,{x:0,y:0,z:0},Number.POSITIVE_INFINITY)));
  }
});
