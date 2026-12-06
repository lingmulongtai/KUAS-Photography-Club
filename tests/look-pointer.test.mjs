import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLookRotation, mountLookControls } from '../src/scripts/hero/look-controls.ts';

function setup(t, enabled=()=>true, orbiting=()=>false, fullTouchLook=()=>false, extraOpts={}) {
  const listeners = new Map(), captured = new Set();
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  globalThis.window = {addEventListener(){}};
  globalThis.document = {addEventListener(){}};
  t.after(() => { globalThis.window=oldWindow; globalThis.document=oldDocument; });
  const el = {
    addEventListener(type, cb){ listeners.set(type,cb); },
    setPointerCapture(id){ captured.add(id); }, hasPointerCapture(id){return captured.has(id);}, releasePointerCapture(id){captured.delete(id);},
    classList:{add(){},remove(){}}, getBoundingClientRect(){return {left:0,top:0,width:600,height:400};},
  };
  const look = createLookRotation(); let taps=0; const zooms=[]; const twists=[];
  const reset=mountLookControls(el,look,()=>taps++,enabled,orbiting,ratio=>zooms.push(ratio),fullTouchLook,(deg)=>twists.push(deg),extraOpts.explorePan);
  const send=(type,x,y,extra={})=>listeners.get(type)({type,isPrimary:true,button:0,pointerType:'mouse',pointerId:1,clientX:x,clientY:y,timeStamp:10,target:{closest(){return null;}},preventDefault(){},...extra});
  return {el,send,look,captured,taps:()=>taps,zooms,twists,reset};
}
test('small mouse release outside is captured, cancelled and never becomes a later hover drag', (t) => {
  const h=setup(t); h.send('pointerdown',599,100);
  assert.ok(h.captured.has(1));
  h.send('pointerup',602,100);
  h.send('pointermove',300,100);
  assert.equal(h.look.state.yaw,0); assert.equal(h.taps(),0);
});

test('two fingers zoom in either direction without rotating or activating a pin', (t)=>{
  const h=setup(t), touch={pointerType:'touch',target:{closest:()=>({})}};
  h.send('pointerdown',100,100,touch);
  h.send('pointerdown',200,100,{...touch,pointerId:2,isPrimary:false});
  h.send('pointermove',300,100,{...touch,pointerId:2,isPrimary:false});
  h.send('pointermove',250,100,{...touch,pointerId:2,isPrimary:false});
  assert.deepEqual(h.zooms,[2,.75]);
  assert.equal(h.look.state.yaw,0);
  h.send('pointerup',250,100,{...touch,pointerId:2,isPrimary:false});
  h.send('pointermove',180,100,touch);
  h.send('pointerup',180,100,touch);
  assert.equal(h.look.state.yaw,0);
  assert.equal(h.taps(),0);
  assert.equal(h.captured.size,0);
  let blocked=false;
  h.send('click',180,100,{preventDefault(){blocked=true;},stopPropagation(){}});
  assert.equal(blocked,true);
  h.send('pointerdown',100,100,{pointerType:'touch'});
  h.send('pointermove',160,100,{pointerType:'touch',timeStamp:30});
  assert.equal(h.look.state.yaw,-18);
});

test('cancel and reset clear every finger and allow a fresh gesture', (t)=>{
  const h=setup(t), touch={pointerType:'touch'};
  for(const end of ['pointercancel','reset']) {
    h.send('pointerdown',100,100,touch);
    h.send('pointerdown',200,100,{...touch,pointerId:2,isPrimary:false});
    if(end==='reset') h.reset(); else h.send(end,100,100,{...touch,target:h.el});
    h.send('pointermove',300,100,{...touch,pointerId:2,isPrimary:false});
    assert.equal(h.zooms.length,0);
    assert.equal(h.captured.size,0);
  }
  h.send('pointerdown',100,100,touch);
  h.send('pointerdown',200,100,{...touch,pointerId:2,isPrimary:false});
  h.send('pointermove',300,100,{...touch,pointerId:2,isPrimary:false});
  assert.deepEqual(h.zooms,[2]);
});
test('touch capture transferred from a child canvas keeps every swipe movement', (t) => {
  const h=setup(t);
  const touch={pointerType:'touch'};
  h.send('pointerdown',100,100,touch);
  h.send('pointermove',120,101,{...touch,timeStamp:30});
  h.send('lostpointercapture',120,101,{...touch,timeStamp:31});
  assert.equal(h.look.state.dragging,true);
  h.send('pointermove',220,110,{...touch,timeStamp:50});
  h.send('pointermove',340,115,{...touch,timeStamp:70});
  assert.equal(h.look.state.yaw,-72);
  h.send('pointerup',340,115,{...touch,timeStamp:80});
  assert.equal(h.look.state.dragging,false);
  assert.equal(h.taps(),0);
  h.send('pointermove',400,115,{...touch,timeStamp:90});
  assert.equal(h.look.state.yaw,-72);
});
test('losing the stage capture ends the drag and clears inertia', (t) => {
  const h=setup(t);
  h.send('pointerdown',100,100);
  h.send('pointermove',220,100,{timeStamp:30});
  const yaw=h.look.state.yaw;
  h.send('lostpointercapture',220,100,{target:h.el,timeStamp:40});
  h.send('pointermove',340,100,{timeStamp:50});
  h.look.step(.1,false);
  assert.equal(h.look.state.yaw,yaw);
  assert.equal(h.look.state.dragging,false);
  assert.equal(h.look.state.vx,0);
});
test('map pin swipes rotate instead of navigating, while short taps stay with the pin', (t) => {
  const h=setup(t);
  const pin={closest:()=>({})};
  for (const pointerType of ['mouse','touch']) {
    h.look.reset();
    h.send('pointerdown',100,100,{pointerType,target:pin});
    assert.equal(h.captured.size,0);
    h.send('pointerup',102,100,{pointerType,target:pin,timeStamp:20});
    let blocked=false;
    h.send('click',102,100,{preventDefault(){blocked=true;},stopPropagation(){}});
    assert.equal(blocked,false);
    assert.equal(h.taps(),0);
    h.send('pointerdown',100,100,{pointerType,target:pin});
    h.send('pointermove',160,100,{pointerType,target:pin,timeStamp:30});
    h.send('lostpointercapture',160,100,{pointerType,target:pin,timeStamp:31});
    h.send('pointermove',280,100,{pointerType,timeStamp:50});
    h.send('pointerup',280,100,{pointerType,timeStamp:60});
    assert.equal(h.look.state.yaw,-54);
    h.send('click',280,100,{preventDefault(){blocked=true;},stopPropagation(){}});
    assert.equal(blocked,true);
    assert.equal(h.taps(),0);
  }
});
test('flight input lock ignores drags and taps until the camera has arrived', (t)=>{
  let arrived=false;
  const h=setup(t,()=>arrived);
  h.send('pointerdown',100,100);h.send('pointermove',240,100);h.send('pointerup',240,100);
  assert.equal(h.look.state.yaw,0);assert.equal(h.taps(),0);assert.equal(h.captured.size,0);
  arrived=true;
  h.send('pointerdown',100,100);h.send('pointermove',240,100);h.send('pointerup',240,100);
  assert.ok(h.look.state.yaw<0);
});
test('short taps remain taps while horizontal drags and vertical touch scrolls do not fire them', (t) => {
  const h=setup(t);
  h.send('pointerdown',100,100); h.send('pointermove',103,100); h.send('pointerup',103,100);
  assert.equal(h.taps(),1);
  h.send('pointerdown',100,100); h.send('pointermove',120,100); h.send('pointerup',120,100);
  assert.equal(h.taps(),1); assert.ok(h.look.state.yaw<0);
  h.send('pointerdown',100,100,{pointerType:'touch'}); h.send('pointermove',101,130,{pointerType:'touch'}); h.send('pointerup',101,130,{pointerType:'touch'});
  assert.equal(h.taps(),1); assert.equal(h.look.state.dragging,false);
});

test('exploration permits vertical touch look without changing normal scrolling', (t) => {
  let exploring=false;
  const h=setup(t,()=>true,()=>false,()=>exploring);
  const touch={pointerType:'touch'};
  h.send('pointerdown',100,100,touch); h.send('pointermove',101,160,{...touch,timeStamp:30}); h.send('pointerup',101,160,touch);
  assert.equal(h.look.state.pitch,0);
  exploring=true;
  h.send('pointerdown',100,100,touch); h.send('pointermove',101,160,{...touch,timeStamp:30}); h.send('pointerup',101,160,touch);
  assert.ok(h.look.state.pitch>0); assert.equal(h.taps(),0);
});

test('full touch look tilts pitch up and down in both panorama and orbit modes', (t) => {
  let orbit=false;
  const h=setup(t,()=>true,()=>orbit,()=>true);
  const touch={pointerType:'touch'};
  for (orbit of [false, true]) {
    h.look.reset();
    h.send('pointerdown',200,200,touch);
    h.send('pointermove',202,280,{...touch,timeStamp:30});
    h.send('pointerup',202,280,touch);
    assert.ok(h.look.state.pitch>15, `downward swipe pitches up (orbit=${orbit})`);
    assert.equal(h.taps(),0);

    h.look.reset();
    h.send('pointerdown',200,200,touch);
    h.send('pointermove',198,120,{...touch,timeStamp:30});
    h.send('pointerup',198,120,touch);
    assert.ok(h.look.state.pitch<-15, `upward swipe pitches down (orbit=${orbit})`);
    assert.equal(h.taps(),0);
  }
});

test('viewpoint and object orbit follow the hand on mouse and touch', (t)=>{
  let orbit=false;
  const h=setup(t,()=>true,()=>orbit);
  for(orbit of [false,true]) {
    for(const [end,lookYaw] of [[180,36],[420,-36]]) {
      for(const pointerType of ['mouse','touch']) {
        h.look.reset();
        h.send('pointerdown',300,100,{pointerType});
        h.send('pointermove',end,100,{pointerType,timeStamp:30});
        h.send('pointerup',end,100,{pointerType,timeStamp:50});
        assert.equal(h.look.state.yaw,orbit?-lookYaw:lookYaw);
        assert.equal(h.look.state.pitch,0);
        assert.equal(h.taps(),0);
      }
    }
  }
});

test('two-finger twist rotates past deadzone while radial pinch keeps twists quiet', (t) => {
  const h = setup(t);
  const touch = { pointerType: 'touch' };
  h.send('pointerdown', 100, 100, touch);
  h.send('pointerdown', 200, 100, { ...touch, pointerId: 2, isPrimary: false });
  // Pure radial move: no twist fired.
  h.send('pointermove', 260, 100, { ...touch, pointerId: 2, isPrimary: false });
  assert.equal(h.twists.length, 0);
  // Rotate finger 2 screen-space clockwise past deadzone.
  h.send('pointermove', 200, 130, { ...touch, pointerId: 2, isPrimary: false });
  h.send('pointermove', 190, 160, { ...touch, pointerId: 2, isPrimary: false });
  assert.ok(h.twists.reduce((s, v) => s + v, 0) > 10);
});

test('right clicks and double clicks never trigger onTap', (t) => {
  let exploreOn = true;
  const h = setup(t, () => true, () => false, () => exploreOn, {
    explorePan: {
      active: () => exploreOn,
      onPan: () => {},
      onPanEnd: () => {},
    },
  });
  h.send('pointerdown', 200, 200, { button: 2 });
  h.send('pointerup', 200, 200, { button: 2 });
  h.send('pointerdown', 200, 200, { button: 0, detail: 2 });
  h.send('pointerup', 200, 200, { button: 0, detail: 2 });
  assert.equal(h.taps(), 0);
});

test('free explore left-drags pan ground, right/Shift-drags rotate, suppresses contextmenu, and supports dblclick', (t) => {
  const pans = [];
  let panEnded = 0;
  let dblClicked = 0;
  let exploreOn = true;
  const h = setup(t, () => true, () => false, () => exploreOn, {
    explorePan: {
      active: () => exploreOn,
      onPan: (dx, dy) => pans.push([dx, dy]),
      onPanEnd: () => panEnded++,
      onDoubleTap: () => dblClicked++,
    },
  });

  // Left drag pans ground instead of turning yaw.
  h.send('pointerdown', 200, 200, { button: 0, shiftKey: false });
  h.send('pointermove', 230, 215, { timeStamp: 25 });
  h.send('pointerup', 230, 215, { timeStamp: 40 });
  assert.deepEqual(pans, [[30, 15]]);
  assert.equal(panEnded, 1);
  assert.equal(h.look.state.yaw, 0);

  // Right drag and Shift+left drag rotate camera & pitch freely.
  h.send('pointerdown', 200, 200, { button: 2 });
  h.send('pointermove', 260, 240, { timeStamp: 60 });
  h.send('pointerup', 260, 240, { button: 2, timeStamp: 75 });
  assert.ok(h.look.state.yaw < 0 && h.look.state.pitch > 0);

  h.look.reset();
  h.send('pointerdown', 200, 200, { button: 0, shiftKey: true });
  h.send('pointermove', 140, 160, { shiftKey: true, timeStamp: 95 });
  h.send('pointerup', 140, 160, { shiftKey: true, timeStamp: 110 });
  assert.ok(h.look.state.yaw > 0 && h.look.state.pitch < 0);

  let ctxPrevented = false;
  h.send('contextmenu', 200, 200, { preventDefault: () => { ctxPrevented = true; } });
  assert.equal(ctxPrevented, true);

  h.send('dblclick', 250, 180);
  assert.equal(dblClicked, 1);
});
