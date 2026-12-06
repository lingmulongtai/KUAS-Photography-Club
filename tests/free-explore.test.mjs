import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAltitudePreset,
  moveExplorer,
  panExplorerOnGround,
  stepExplorerInertia,
  zoomExplorerTowardRay,
} from '../src/scripts/hero/free-explore.ts';
import { fromLocal, toLocal } from '../src/scripts/hero/geo.ts';
test('manual travel is frame bounded, keeps terrain clearance and cannot leave the mapped area',()=>{
  const p={x:0,y:100,z:0};moveExplorer(p,0,1,0,0,.1,false,()=>40);assert.equal(p.z,-18);
  moveExplorer(p,90,1,0,0,.1,false,()=>110);assert.ok(p.x>17);assert.equal(p.y,135);
  p.x=12499;p.z=19499;p.y=2999;moveExplorer(p,180,1,-1,1,30,true,()=>200);assert.ok(p.x<=12500&&p.z<=19500&&p.y<=3000);
});


test('travel can enter Osaka using the shipped outer terrain instead of the old Kyoto limit',async()=>{
  const {readFile}=await import('node:fs/promises');
  const {toLocal}=await import('../src/scripts/hero/geo.ts');
  const meta=JSON.parse(await readFile(new URL('../public/kyoto/terrain.json',import.meta.url)));
  const p={...toLocal(34.702911,135.495896),y:180};
  const before={...p};
  moveExplorer(p,180,1,0,0,.1,false,()=>10,meta.outer.box);
  assert.equal(p.x,before.x);
  assert.equal(p.z,before.z+18,'movement at Osaka never clamps back to Kyoto');
  for(let i=0;i<500;i++)moveExplorer(p,180,1,0,0,.1,true,()=>10,meta.outer.box);
  assert.equal(p.z,meta.outer.box[3]-500,'travel still stops before the actual terrain edge');
});


test('acceleration increases movement speed while retaining the frame bound',()=>{
  const normal={x:0,y:100,z:0},fast={...normal};
  moveExplorer(normal,0,1,0,0,.1,false,()=>0);
  moveExplorer(fast,0,1,0,0,.1,true,()=>0);
  assert.equal(normal.z,-18);
  assert.equal(fast.z,-65);
});

test('fromLocal inverts toLocal accurately across Kyoto and Kansai', () => {
  const sample = toLocal(35.0157, 135.6656);
  const back = fromLocal(sample.x, sample.z);
  assert.ok(Math.abs(back.lat - 35.0157) < 1e-8);
  assert.ok(Math.abs(back.lon - 135.6656) < 1e-8);
});

test('panExplorerOnGround moves opposite to drag and stepExplorerInertia decays frame-rate-independently', () => {
  const ground = () => 40;
  const p = { x: 0, y: 240, z: 0 };
  const vel = panExplorerOnGround(p, 0, 50, 20, 800, 50, 0.016, ground);
  assert.ok(p.x < 0, 'dragging right pulls ground right (camera moves left)');
  assert.ok(p.z < 0, 'dragging down moves north forward');
  assert.ok(vel.vx < 0 && vel.vz < 0);

  const a = { ...p };
  const b = { ...p };
  const va = { ...vel };
  const vb = { ...vel };
  stepExplorerInertia(a, va, 0.1, false, ground);
  for (let i = 0; i < 10; i++) stepExplorerInertia(b, vb, 0.01, false, ground);
  assert.ok(Math.abs(a.x - b.x) < 1e-6);
  assert.ok(Math.abs(a.z - b.z) < 1e-6);

  const shallow = { x: 0, y: 240, z: 0 };
  const steep = { x: 0, y: 240, z: 0 };
  panExplorerOnGround(shallow, 0, 0, 20, 800, 50, 0.016, ground, undefined, -10);
  panExplorerOnGround(steep, 0, 0, 20, 800, 50, 0.016, ground, undefined, -60);
  assert.ok(Math.abs(shallow.z) > Math.abs(steep.z), 'oblique view scales forward pan past steep top-down');

  const c = { ...p };
  const vc = { ...vel };
  assert.equal(stepExplorerInertia(c, vc, 0.1, true, ground), false);
  assert.equal(c.x, p.x);
  assert.equal(vc.vx, 0);
});

test('zoomExplorerTowardRay moves toward ray without breaching floor and applyAltitudePreset sets AGL/pitch', () => {
  const ground = () => 50;
  const p = { x: 0, y: 500, z: 0 };
  zoomExplorerTowardRay(p, { x: 0, y: -0.5, z: -0.866 }, 2, ground);
  assert.ok(p.y < 500 && p.y >= 75);
  assert.ok(p.z < 0);

  const low = { x: 0, y: 80, z: 0 };
  zoomExplorerTowardRay(low, { x: 0, y: -0.8, z: -0.6 }, 4, ground);
  assert.ok(low.y >= 75);

  const s = applyAltitudePreset(low, 'street', ground);
  assert.equal(low.y, 95);
  assert.equal(s.pitchDeg, -8);

  const ae = applyAltitudePreset(low, 'aerial', ground);
  assert.equal(low.y, 930);
  assert.equal(ae.pitchDeg, -42);
});
