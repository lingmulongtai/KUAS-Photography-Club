import {test} from 'node:test';
import assert from 'node:assert/strict';
import {alpineSnowlineM,audioSeasonProfile,climateOf,seasonWeights} from '../src/scripts/hero/seasons.ts';
import {philosopherCherries} from '../src/scripts/hero/philosopher-cherries.ts';
test('automatic scenery follows the Kyoto month and manual presets remain independent of the date',()=>{
  assert.equal(seasonWeights('auto',4).spring,1);assert.equal(seasonWeights('auto',8).snow,0);
  assert.equal(seasonWeights('auto',8).summer,1);assert.ok(seasonWeights('auto',6).summer>0);
  assert.ok(seasonWeights('auto',11).autumn>seasonWeights('auto',10).autumn);
  assert.ok(seasonWeights('auto',1).snow>0);assert.equal(seasonWeights('winter',8).snow,1);
  assert.equal(seasonWeights('spring',12).spring,1);assert.equal(seasonWeights('summer',1).snow,0);
  assert.equal(seasonWeights('summer',1).summer,1);assert.equal(seasonWeights('winter',8).summer,0);
  // May must NOT keep cherry blossoms in full bloom
  assert.deepEqual(seasonWeights('auto',5),{spring:0,summer:0,autumn:0,snow:0});
});
test('the sky follows the scenery season: the Kyoto month on auto, the preset otherwise',()=>{
  assert.equal(climateOf('auto',4),'spring');assert.equal(climateOf('auto',8),'summer');
  assert.equal(climateOf('auto',11),'autumn');assert.equal(climateOf('auto',1),'winter');
  assert.equal(climateOf('auto',12),'winter');assert.equal(climateOf('winter',8),'winter');
  assert.ok(seasonWeights('auto',1).snow>seasonWeights('auto',12).snow);
});
test('bounded cherry scenery rejects building and water collisions instead of moving the existing city',()=>{
  const all=philosopherCherries(()=>50,()=>false);assert.ok(all.length>40&&all.length<90);
  const clear=philosopherCherries(()=>50,(x,z)=>x<3300||z> -1400);
  assert.ok(clear.length>0&&clear.length<all.length);assert.ok(clear.every(t=>t.x>=3303&&t.z<= -1403&&t.y===50&&t.cherry));
});
test('alpineSnowlineM provides realistic month-aware snowlines across all 12 months and never collapses to 0 m in May',()=>{
  const expectedByMonth={
    1:1800,2:1800,3:2150,4:2150,5:2600,6:2950,
    7:3200,8:3200,9:3050,10:2850,11:2550,12:1950,
  };
  for(let m=1;m<=12;m++){
    const sl=alpineSnowlineM('auto',m);
    assert.equal(sl,expectedByMonth[m],`month ${m} expected ${expectedByMonth[m]} m, got ${sl}`);
    assert.ok(sl>=1800&&sl<=3200,`month ${m} snowline must stay in realistic Japan alpine range, never 0 m`);
  }
  assert.ok(
    alpineSnowlineM('auto',4)<alpineSnowlineM('auto',5)&&
    alpineSnowlineM('auto',5)<alpineSnowlineM('auto',6)&&
    alpineSnowlineM('auto',6)<alpineSnowlineM('auto',7),
    'spring-to-summer snowline must rise smoothly: Apr (2150) < May (2600) < Jun (2950) < Jul (3200)',
  );
  assert.equal(alpineSnowlineM('winter',8),1800);
  assert.equal(alpineSnowlineM('spring',12),2150);
  assert.equal(alpineSnowlineM('summer',1),3200);
  assert.equal(alpineSnowlineM('autumn',5),2650);
  assert.ok(alpineSnowlineM('auto',Number.NaN)>=1800,'non-finite month still never collapses to 0 m');
});
test('audioSeasonProfile gives May explicit fresh-green birdsong & breeze weights while keeping all 12 months non-silent',()=>{
  const may=audioSeasonProfile('auto',5);
  assert.deepEqual(may,{spring:0.65,summer:0.20,autumn:0,winter:0,freshGreen:1.0});
  assert.ok(may.freshGreen>0&&may.spring>0,'May audio profile must have active freshGreen & late-spring birdsong');

  for(let m=1;m<=12;m++){
    const p=audioSeasonProfile('auto',m);
    assert.ok(p.spring+p.summer+p.autumn+p.winter>0,`month ${m} must not be dead silent`);
    if(m!==5){
      const w=seasonWeights('auto',m);
      assert.deepEqual(p,{spring:w.spring,summer:w.summer,autumn:w.autumn,winter:w.snow,freshGreen:0});
    }
  }
  assert.deepEqual(audioSeasonProfile('spring',11),{spring:1,summer:0,autumn:0,winter:0,freshGreen:0});
  assert.deepEqual(audioSeasonProfile('summer',1),{spring:0,summer:1,autumn:0,winter:0,freshGreen:0});
  assert.deepEqual(audioSeasonProfile('autumn',4),{spring:0,summer:0,autumn:1,winter:0,freshGreen:0});
  assert.deepEqual(audioSeasonProfile('winter',7),{spring:0,summer:0,autumn:0,winter:1,freshGreen:0});
});
