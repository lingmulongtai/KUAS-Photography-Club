import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {HOME_LANGUAGE_SWITCH_HASH, LANGUAGE_KEY} from '../src/lib/i18n.ts';

const source=readFileSync(new URL('../src/components/HeroIntro.astro',import.meta.url),'utf8');
const script=source.match(/<script is:inline>([\s\S]*?)<\/script>/)[1];
const classes=()=>{
  const set=new Set();
  return {add:value=>set.add(value),remove:value=>set.delete(value),contains:value=>set.has(value)};
};
function mount({unsupported=false,throws=false,reduced=true,animated=false,userAgent='Mozilla/5.0',hostname='kuas-photography-club.vercel.app',hash='',search='',lang='',savedLang=null,phrases=[],readyPhrase='ピント合いました'}={}) {
  const document=new EventTarget(),button=new EventTarget(),attributes=new Map(),styles=new Map(),percent={textContent:'00%'};
  const flavor={textContent:phrases[0]??'',style:{visibility:''},animate:animated?(_frames,options)=>{flavorAnimations.push(options);return {cancel(){}};}:undefined};
  const statusRow={classList:classes()};
  const animations=[],flavorAnimations=[],ring=[];
  const animate=(_frames,options)=>{animations.push(options);return {finished:new Promise(()=>{}),cancel(){}};};
  const flash={animate};
  const element=()=>({style:{setProperty(){}},animate:animated?animate:undefined});
  const iris=element(),parts={'.intro-head':element(),'.intro-city':element(),'.intro-foot':element()};
  // the ring's half turns and its dot: their compositor animations are kept apart from the exit's
  const turn=()=>({style:{},animate:animated?(frames,options)=>{ring.push({frames,options});return {cancel(){},startTime:0};}:undefined});
  const turns={'.is-low .intro-turn':turn(),'.is-high .intro-turn':turn(),'.intro-ring-dot':turn()};
  const progress={setAttribute:(key,value)=>attributes.set(key,value),getBoundingClientRect:()=>({left:100,top:100,width:120,height:120})};
  class Dialog extends EventTarget {
    dataset={languageSwitchHash:HOME_LANGUAGE_SWITCH_HASH,languageKey:LANGUAGE_KEY,flavorPhrases:JSON.stringify(phrases),flavorReady:JSON.stringify([].concat(readyPhrase))};
    open=false;closed=0;classList=classes();style={setProperty:(key,value)=>styles.set(key,value)};
    animate=animated?animate:undefined;
    showModal(){if(throws)throw Error('unsupported state');this.open=true;}
    close(){this.open=false;this.closed++;this.dispatchEvent(new Event('close'));}
    querySelector(selector){return selector==='button'?button:selector==='.intro-percent'?percent:selector==='.intro-flavor'?flavor:
      selector==='.intro-status'?statusRow:selector==='.intro-flash'?flash:
      selector==='.intro-iris'?iris:parts[selector]??turns[selector]??progress;}
  }
  const intro=new Dialog();if(unsupported)intro.showModal=undefined;
  document.currentScript={previousElementSibling:intro};document.documentElement={classList:classes(),lang};
  const storage={getItem:k=>(k===LANGUAGE_KEY?savedLang:null)};
  let delay,cleared=false,frames=[],clock=0,nextTimer=0;
  const timers=new Map();
  const advance=ms=>{
    const end=clock+ms;
    for(;;){
      const due=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
      if(!due||due[1].at>end+1e-8)break;
      clock=due[1].at;timers.delete(due[0]);due[1].callback();
    }
    clock=end;
  };
  runInNewContext(script,{document,Event,navigator:{userAgent},location:{hostname,hash,search},localStorage:storage,URLSearchParams,HTMLDialogElement:Dialog,matchMedia:()=>({matches:reduced}),
    performance:{now:()=>clock},innerWidth:1280,innerHeight:720,
    setTimeout:(callback,ms)=>{delay=ms;const id=++nextTimer;timers.set(id,{callback,at:clock+ms});return id;},
    clearTimeout:id=>{cleared=true;timers.delete(id);},
    requestAnimationFrame:callback=>frames.push(callback),cancelAnimationFrame:()=>{frames=[];}});
  const emit=(type,detail)=>document.dispatchEvent(new CustomEvent(type,{detail}));
  // play display frames at 60 fps
  const run=seconds=>{for(let i=0;i<Math.round(seconds*60);i++){const due=frames;frames=[];advance(1000/60);due.forEach(frame=>frame(clock));}};
  const expire=()=>{const due=[...timers.values()].sort((a,b)=>a.at-b.at)[0];if(due)advance(due.at-clock);};
  return {intro,document,button,attributes,styles,percent,flavor,statusRow,animations,flavorAnimations,ring,turns,emit,run,advance,get delay(){return delay;},get scheduledTimers(){return nextTimer;},get pendingTimers(){return timers.size;},expire,get cleared(){return cleared;}};
}

test('deployment screenshots use the still scene while normal browsers retain the intro',()=>{
  const headless='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/153.0.8010.0 Safari/537.36';
  for(const options of [{userAgent:'Vercelbot (+https://vercel.com)'}, {userAgent:'vercel-screenshot-bot'},
    {userAgent:headless,hostname:'kuas-photography-club-39qmebkmq-lingmulongtais-projects.vercel.app'}]) {
    const state=mount(options);
    assert.equal(state.intro.open,false);
    assert.equal(state.document.documentElement.classList.contains('hero-intro-open'),false);
    assert.ok(state.document.documentElement.classList.contains('screenshot-preview'));
  }
  for(const userAgent of ['Mozilla/5.0', 'Googlebot/2.1', 'NotVercelbot/1.0', headless]) {
    assert.equal(mount({userAgent}).intro.open,true,userAgent);
  }
  assert.equal(mount({userAgent:headless,hostname:'localhost'}).intro.open,true);
});

test('switching the home language skips the modal and leaves the live scene enabled',()=>{
  const state=mount({hash:HOME_LANGUAGE_SWITCH_HASH,reduced:false,animated:true});
  assert.equal(state.intro.open,false);
  assert.equal(state.document.documentElement.classList.contains('hero-intro-open'),false);
  assert.equal(state.document.documentElement.classList.contains('screenshot-preview'),false);
  assert.equal(state.scheduledTimers,0);
  assert.equal(mount({hash:'#intro'}).intro.open,true);
});

test('intro opens immediately, reports real progress, then releases the page on readiness',()=>{
  const state=mount();assert.equal(state.intro.open,true);
  assert.ok(state.document.documentElement.classList.contains('hero-intro-open'));
  state.emit('hero:progress',.6);assert.equal(state.attributes.get('aria-valuenow'),'60');
  assert.equal(state.styles.get('--progress'),'0.6');assert.equal(state.percent.textContent,'60%');
  state.emit('hero:ready');assert.equal(state.intro.open,false);assert.ok(state.cleared);
  assert.equal(state.document.documentElement.classList.contains('hero-intro-open'),false);
  state.emit('hero:progress',.8);state.emit('hero:error');assert.equal(state.percent.textContent,'60%');
  assert.equal(state.intro.closed,1,'late events cannot reopen or close the intro twice');
});

test('the page hears once the intro is gone',()=>{
  const state=mount();let heard=0;state.document.addEventListener('hero:intro-done',()=>heard++);
  state.emit('hero:progress',.5);assert.equal(heard,0);
  state.emit('hero:ready');assert.equal(heard,1);state.emit('hero:error');assert.equal(heard,1);
});

test('skip, Escape and a required-data error each dismiss without waiting for a download',()=>{
  for(const action of ['skip','escape','error']){
    const state=mount();
    if(action==='skip')state.button.dispatchEvent(new Event('click'));
    if(action==='error')state.emit('hero:error');
    if(action==='escape'){
      const event=new Event('cancel',{cancelable:true});state.intro.dispatchEvent(event);assert.ok(event.defaultPrevented);
    }
    assert.equal(state.intro.open,false,action);assert.equal(state.intro.closed,1);
    assert.equal(state.document.documentElement.classList.contains('hero-intro-open'),false);
  }
});

test('a missing main bundle cannot block the site beyond the stall watchdog, even without animation frames',()=>{
  const state=mount();assert.equal(state.delay,14000);
  state.advance(13999);assert.equal(state.intro.open,true);state.advance(1);
  assert.equal(state.intro.open,false);assert.ok(state.cleared);
  state.emit('hero:ready');assert.equal(state.intro.closed,1);
});

test('unsupported or failed modal setup leaves the document usable',()=>{
  for(const options of [{unsupported:true},{throws:true}]){
    const state=mount(options);assert.equal(state.intro.open,false);
    assert.equal(state.document.documentElement.classList.contains('hero-intro-open'),false);
    state.emit('hero:progress',.5);assert.equal(state.percent.textContent,'00%');
  }
});

test('on open without reduced motion, progress smoothly creeps immediately and never reaches 100% before ready',()=>{
  const state=mount({reduced:false});
  const firstSec=[];
  for(let i=0;i<60;i++){state.run(1/60);firstSec.push(parseInt(state.percent.textContent));}
  assert.ok(firstSec.at(-1)>0,'creeping comes alive within the first second');
  assert.ok(firstSec.every((v,i)=>i===0||v>=firstSec[i-1]),'monotonic during initial creep');
  assert.equal(state.attributes.get('aria-valuenow'),undefined,'aria-valuenow stays tied to real progress, not creep');
  // Even through a long idle stall (13 s with no real progress), creep continues smoothly without hitting 100%
  state.run(12);
  const beforeWatchdog=parseInt(state.percent.textContent);
  assert.ok(beforeWatchdog>firstSec.at(-1),'continues gliding across multi-second stalls');
  assert.ok(beforeWatchdog<=96&&beforeWatchdog<100,'never falsely reaches 100% before hero:ready');
  assert.equal(state.intro.open,true,'still open before 14 s stall watchdog');
  // Fake creep never resets the stall watchdog: 14 s with no real progress still dismisses cleanly.
  state.advance(1000);
  assert.equal(state.intro.open,false,'stall watchdog still fires at 14 s when no real progress arrives');
  assert.equal(state.pendingTimers,0,'zero lingering timers after watchdog dismissal');
});

test('a jump in loading glides smoothly through real progress and keeps creeping across 5-second gaps without stepping backward',()=>{
  const state=mount({reduced:false});
  state.emit('hero:progress',.15);state.run(.6);
  const afterFirst=parseInt(state.percent.textContent);
  assert.ok(afterFirst>=15,'catches up smoothly to first real progress');
  assert.equal(state.attributes.get('aria-valuenow'),'15','assistive technology hears the real value');
  // When trickle has moved ahead of a small real progress update, never jump backward
  state.run(1.4);
  const aheadOfReal=parseInt(state.percent.textContent);
  assert.ok(aheadOfReal>15,'trickle keeps advancing smoothly ahead of 15%');
  state.emit('hero:progress',.18);
  assert.equal(state.attributes.get('aria-valuenow'),'18','aria-valuenow updates to exact real progress');
  state.run(.2);
  assert.ok(parseInt(state.percent.textContent)>=aheadOfReal,'never jumps backward when real progress arrives behind trickle');
  // Big jump glides through intermediate values smoothly into continuous creep
  state.emit('hero:progress',.6);assert.equal(state.attributes.get('aria-valuenow'),'60','assistive technology hears the real value');
  const seen=[];
  for(let i=0;i<60;i++){state.run(1/60);seen.push(parseInt(state.percent.textContent));}
  assert.ok(seen[2]<55,'no snap to the new value');
  assert.ok(seen.every((value,i)=>i===0||value>=seen[i-1]),'never runs backwards');
  assert.ok(new Set(seen.filter(value=>value>aheadOfReal&&value<=60)).size>8,'passes smoothly through intermediate values');
  assert.ok(seen.at(-1)>=60,'reaches real target smoothly');
  // During a 5-second gap between hero:progress events, percent & ring keep advancing monotonically
  const gapSamples=[];
  for(let s=0;s<5;s++){state.run(1);gapSamples.push(parseInt(state.percent.textContent));}
  assert.ok(gapSamples.every((v,i)=>i===0||v>=gapSamples[i-1]),'monotonic throughout 5-second gap');
  assert.ok(gapSamples.at(-1)>seen.at(-1),'keeps advancing during a 5-second gap without stalling');
  assert.ok(gapSamples.at(-1)<=96,'never falsely reaches 100% during creep');
  assert.equal(state.attributes.get('aria-valuenow'),'60','aria-valuenow stays at exact real progress during creep');
});

test('reduced motion disables trickle completely and reports exact real progress only',()=>{
  const state=mount({reduced:true});
  state.run(5);
  assert.equal(state.percent.textContent,'00%','no trickle before real progress under reduced motion');
  state.emit('hero:progress',.42);
  assert.equal(state.percent.textContent,'42%');
  assert.equal(state.attributes.get('aria-valuenow'),'42');
  state.run(5);
  assert.equal(state.percent.textContent,'42%','stays locked to real progress during pauses under reduced motion');
  state.emit('hero:ready');
  assert.equal(state.intro.open,false);
  assert.equal(state.pendingTimers,0);
});

test('readiness lets the count reach 100% before the scene opens, and opens promptly without artificial delay',()=>{
  const state=mount({reduced:false});
  state.emit('hero:progress',.6);state.run(2);state.emit('hero:ready');
  assert.equal(state.intro.open,true,'the count finishes first');
  state.run(.5);assert.equal(state.percent.textContent,'100%');assert.equal(state.intro.open,false);
  assert.equal(state.pendingTimers,0,'zero lingering timers after ready dismissal');
  // frames stop in a background tab: the page still opens promptly after readiness
  const stalled=mount({reduced:false});stalled.emit('hero:progress',.3);stalled.emit('hero:ready');
  assert.ok(stalled.delay<=800,'background tab closes promptly after ready');stalled.expire();assert.equal(stalled.intro.open,false);
  assert.equal(stalled.pendingTimers,0);
  // skipping does not wait for the count
  const skipped=mount({reduced:false});skipped.emit('hero:progress',.4);skipped.emit('hero:ready');
  skipped.button.dispatchEvent(new Event('click'));assert.equal(skipped.intro.open,false);
  assert.equal(skipped.pendingTimers,0);
});

test('a fast load plays a brief continuous glide to 100% without holding a multi-second floor',()=>{
  const state=mount({reduced:false});
  state.emit('hero:progress',.2);state.run(.2);
  assert.ok(parseInt(state.percent.textContent)<30);
  state.emit('hero:ready');
  const seen=[];
  for(let i=0;i<24;i++){state.run(1/60);seen.push(parseInt(state.percent.textContent));}
  assert.equal(state.intro.open,true);
  assert.ok(seen.at(-1)<100,'the count stays in motion during the glide');
  assert.ok(seen.every((value,i)=>i===0||value>=seen[i-1]));
  assert.ok(new Set(seen).size>10,'the count advances smoothly to 100%');
  state.run(.45);assert.equal(state.percent.textContent,'100%');assert.equal(state.intro.open,false);
});

test('active progress extends the stall watchdog until readiness, bounded by the hard cap',()=>{
  const state=mount({reduced:false});
  state.advance(8000);state.emit('hero:progress',.3);
  state.advance(9000);state.emit('hero:progress',.7);
  // Still open past 17 s because real progress is arriving
  assert.equal(state.intro.open,true);
  // Stalling for 14 s without further progress dismisses cleanly
  state.advance(13999);assert.equal(state.intro.open,true);
  state.advance(1);assert.equal(state.intro.open,false);
  // Continuous progress still cannot exceed the 35 s hard cap
  const capped=mount({reduced:false});
  for(let step=1;step<=7;step++){
    capped.advance(5000);
    if(step<7){capped.emit('hero:progress',step*.12);assert.equal(capped.intro.open,true);}
  }
  assert.equal(capped.intro.open,false);
  const percent=capped.percent.textContent;
  capped.emit('hero:progress',1);capped.emit('hero:ready');capped.emit('hero:error');
  assert.equal(capped.intro.closed,1);assert.equal(capped.percent.textContent,percent);
});

test('late readiness and duplicate ready events still close cleanly within the hard cap',()=>{
  const state=mount({reduced:false});
  state.advance(8000);state.emit('hero:progress',.5);
  state.advance(9000);state.emit('hero:progress',.85);
  state.advance(8000);state.emit('hero:ready');
  state.run(.15);state.emit('hero:ready');assert.equal(state.intro.open,true);
  state.run(.6);assert.equal(state.intro.open,false);assert.equal(state.intro.closed,1);
});

test('the watchdog releases the modal at once and still opens onto the page with the iris',()=>{
  const state=mount({reduced:false,animated:true});
  state.emit('hero:progress',.4);
  state.advance(14000);
  assert.equal(state.intro.open,false);assert.equal(state.intro.closed,1);
  assert.equal(state.document.documentElement.classList.contains('hero-intro-open'),false,'scrolling is released immediately');
  assert.ok(state.intro.classList.contains('is-leaving'),'no cut straight to the page');
  assert.ok(state.animations.some(({duration})=>duration===900));
});

test('an early exit closes the modal before its animation and bounds the remaining visual transition',()=>{
  const state=mount({reduced:false,animated:true});
  state.advance(3500);state.button.dispatchEvent(new Event('click'));
  assert.equal(state.intro.open,false);
  assert.equal(state.document.documentElement.classList.contains('hero-intro-open'),false);
  assert.ok(state.animations.length>=2);
  assert.ok(state.animations.every(({duration,delay=0})=>duration+delay<=550),'a skip opens briskly');
});

test('a late but successful load still plays the whole opening instead of skipping it',()=>{
  const state=mount({reduced:false,animated:true});
  state.advance(8000);state.emit('hero:progress',.8);
  state.run(1);state.emit('hero:ready');state.run(.8);
  assert.equal(state.intro.open,false);
  assert.ok(state.animations.some(({duration})=>duration===900),'the iris keeps its full length');
});

test('the ring is handed to the compositor and keeps the upper half hidden before halfway so no 50% dot leaks',()=>{
  const state=mount({reduced:false,animated:true});
  // Initial creep starts immediately on open (0 -> 0.28, strictly below HALF)
  assert.equal(state.ring.length,3,'initial creep hands all three ring layers to the compositor immediately');
  const [,highInit]=state.ring;
  assert.ok(highInit.frames.every(frame=>frame.opacity===0),'upper half stays invisible during initial creep');
  // A low real progress update whose creep cap (0.47) stays below HALF keeps upper half hidden
  state.emit('hero:progress',.25);
  assert.equal(state.ring.length,6);
  const [,highEarly]=state.ring.slice(-3);
  assert.ok(highEarly.frames.every(frame=>frame.opacity===0),'upper half stays invisible before 50% handover');
  // A progress update crossing 50% builds a continuous compound glide with exact handover stops
  state.emit('hero:progress',.65);
  assert.equal(state.ring.length,9,'initial creep + two progress glides of three ring layers');
  const [low,high]=state.ring.slice(-3),deg=frame=>parseFloat(frame.transform.slice(7));
  for(const {frames,options} of state.ring.slice(-3)){
    assert.ok(frames.every(frame=>/^rotate\(-?[\d.e-]+deg\)$/.test(frame.transform)),'transforms only');
    assert.ok(frames.every((frame,i)=>frame.offset>=0&&frame.offset<=1&&(i===0||frame.offset>=frames[i-1].offset)),'valid monotonic WAAPI offsets');
    assert.equal(options.fill,'both');assert.ok(options.duration>=6780,'compound glide keeps compositor moving across catch-up + creep');
  }
  // the low half is complete and the high half stays opacity 0 until crossing halfway
  const handover=low.frames.findIndex(frame=>deg(frame)===0);
  assert.ok(handover>0);assert.ok(Math.abs(deg(high.frames[handover])+180)<.01);
  assert.ok(high.frames.slice(0,handover).every(frame=>frame.opacity===0),'hidden right up to handover');
  assert.equal(high.frames.at(-1).opacity,1,'visible once past halfway');
  assert.ok(deg(high.frames.at(-1))>-180,'past halfway the high half turns in');
  // Stale/backward progress never triggers a new glide or steps backward
  state.emit('hero:progress',.5);assert.equal(state.ring.length,9,'no step backwards');
  // Also verify handover when crossing 50% during the creep tail (e.g. real=0.45 -> creepCap=0.67)
  const creepCross=mount({reduced:false,animated:true});
  creepCross.emit('hero:progress',.45);
  const [lowC,highC]=creepCross.ring.slice(-3);
  const handC=lowC.frames.findIndex(frame=>deg(frame)===0);
  assert.ok(handC>0);assert.ok(Math.abs(deg(highC.frames[handC])+180)<.01);
  assert.ok(highC.frames.slice(0,handC).every(frame=>frame.opacity===0),'hidden right up to creep-phase handover');
  assert.equal(highC.frames.at(-1).opacity,1);
});

test('without compositor animations the ring is still placed every frame and hides the upper half before halfway',()=>{
  const state=mount({reduced:false});
  state.emit('hero:progress',.2);state.run(.5);
  assert.match(state.turns['.intro-ring-dot'].style.transform,/^rotate\([\d.e-]+deg\)$/);
  assert.equal(state.turns['.is-high .intro-turn'].style.opacity,'0');
  state.emit('hero:progress',.7);state.run(1);
  assert.equal(state.turns['.is-high .intro-turn'].style.opacity,'1');
});

test('playful loading phrases rotate smoothly while loading, settle on ready, and clean up timers on exit',()=>{
  const phrases=['レンズの曇りを拭き取り中…','京都の空気を現像中…','ちょうどいい雲を探し中…'];
  const state=mount({reduced:false,animated:true,phrases,readyPhrase:'ピント合いました'});
  assert.ok(phrases.includes(state.flavor.textContent),'initial phrase comes from the curated pool');
  const seen=new Set([state.flavor.textContent]);
  state.advance(1500);seen.add(state.flavor.textContent);
  state.advance(1500);seen.add(state.flavor.textContent);
  assert.equal(seen.size,3,'cycles through every phrase without repeating prematurely');
  assert.equal(state.flavorAnimations.length,2,'animates each phrase swap');
  assert.equal(state.statusRow.classList.contains('is-focused'),false);

  state.emit('hero:ready');
  assert.equal(state.flavor.textContent,'ピント合いました');
  assert.equal(state.statusRow.classList.contains('is-focused'),true);
  state.run(.8);
  assert.equal(state.intro.open,false);
  assert.equal(state.pendingTimers,0,'all timers are cleared after dismissal');

  // Skipping immediately clears both the stall watchdog and flavor rotation timer.
  const skipped=mount({reduced:false,phrases,readyPhrase:'In focus'});
  skipped.button.dispatchEvent(new Event('click'));
  assert.equal(skipped.pendingTimers,0);

  // Reduced motion keeps a steady initial phrase without rotating until ready.
  const calm=mount({reduced:true,phrases,readyPhrase:'In focus'});
  const initial=calm.flavor.textContent;
  calm.advance(4500);
  assert.equal(calm.flavor.textContent,initial);
  calm.emit('hero:ready');
  assert.equal(calm.flavor.textContent,'In focus');
  assert.equal(calm.pendingTimers,0);

  // The ready line is drawn from its own pool each visit.
  const cues=['ピント、合いました','現像、上がりました','カシャッ'];
  const shown=new Set();
  for(let i=0;i<40;i++){const visit=mount({reduced:true,phrases,readyPhrase:cues});visit.emit('hero:ready');shown.add(visit.flavor.textContent);}
  assert.ok([...shown].every(text=>cues.includes(text)));
  assert.ok(shown.size>1,'more than one ready line appears across visits');

  // A line with its own punchline pays it off on ready; a plain line draws a ready cue.
  const pairs=[['レンズキャップをまた探しています…','ありました。ポケットに'],['猫を撮ろうとして逃げられています…','猫、振り向きました']];
  for(let i=0;i<10;i++){
    const visit=mount({reduced:true,phrases:pairs,readyPhrase:'ピント、合いました'});
    const pair=pairs.find(([line])=>line===visit.flavor.textContent);
    assert.ok(pair,'shows the setup, not the punchline');
    visit.emit('hero:ready');
    assert.equal(visit.flavor.textContent,pair[1]);
  }
  // The punchline holds the intro open long enough to be read, then it closes.
  const joke=mount({reduced:false,phrases:pairs});
  joke.emit('hero:progress',.9);joke.run(1);joke.emit('hero:ready');
  joke.run(.6);assert.equal(joke.intro.open,true,'punchline is still on screen');
  joke.run(.5);assert.equal(joke.intro.open,false);
  const plain=mount({reduced:true,phrases:['光が回るのを待っています…'],readyPhrase:'ピント、合いました'});
  plain.emit('hero:ready');
  assert.equal(plain.flavor.textContent,'ピント、合いました');

  // Source template ships both Japanese and English phrase pools and accessible calm status.
  assert.match(source,/東山三十六峰をなぞっています…/);
  assert.match(source,/Tracing Higashiyama’s 36 peaks…/);
  assert.match(source,/role="status"/);
  // The phrase sits under the club name in the centred head, not in the footer.
  assert.match(source,/class="intro-name"[^<]*<\/p>\s*<p class="intro-flavor"[^>]*>[^<]*<\/p>\s*<\/div>\s*<div class="intro-city"/);
});

test('saved English preference reloads English intro phrases when home:language fires and never leaks Japanese',()=>{
  const jaPhrases=['東山三十六峰をなぞっています…',['光が回るのを待っています…','光、回りました']];
  const enPhrases=['Tracing Higashiyama peaks…',['Waiting for good light…','Here it is']];
  const state=mount({reduced:false,animated:true,lang:'ja',savedLang:'en',phrases:jaPhrases,readyPhrase:'ピント、合いました'});
  assert.equal(state.flavor.style.visibility,'hidden','suppresses initial Japanese flash while locale swap runs');
  state.intro.dataset.flavorPhrases=JSON.stringify(enPhrases);
  state.intro.dataset.flavorReady=JSON.stringify(['In focus']);
  state.document.dispatchEvent(new Event('home:language'));
  assert.equal(state.flavor.style.visibility,'');
  const first=state.flavor.textContent;
  assert.ok(['Tracing Higashiyama peaks…','Waiting for good light…'].includes(first),'switches to English pool immediately');
  state.advance(1500);
  const second=state.flavor.textContent;
  assert.ok(['Tracing Higashiyama peaks…','Waiting for good light…'].includes(second) && second!==first);
  state.emit('hero:ready');
  assert.ok(['Here it is','In focus'].includes(state.flavor.textContent),'ready line comes strictly from English pool');
  assert.doesNotMatch(state.flavor.textContent,/[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/);
  state.run(1.1);
  assert.equal(state.pendingTimers,0);
});
