import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPLORE_CEILING,
  ORBIT_PITCH_MAX,
  ORBIT_PITCH_MIN,
  applyAltitudePreset,
  applyOrbitDelta,
  dragOrbitPivot,
  moveExplorer,
  projectPointToNdc,
  startGrabPan,
  startOrbitPivot,
  stepExplorerInertia,
  stepGrabPan,
  stepOrbitInertia,
  zoomExplorerTowardRay,
} from '../src/scripts/hero/free-explore.ts';
import { fromLocal, toLocal } from '../src/scripts/hero/geo.ts';
test('manual travel is frame bounded, keeps terrain clearance and cannot leave the mapped area',()=>{
  const p={x:0,y:100,z:0};moveExplorer(p,0,1,0,0,.1,false,()=>40);assert.equal(p.z,-18);
  moveExplorer(p,90,1,0,0,.1,false,()=>110);assert.ok(p.x>17);assert.equal(p.y,135);
  p.x=12499;p.z=19499;p.y=EXPLORE_CEILING-1;moveExplorer(p,180,1,-1,1,30,true,()=>200);assert.ok(p.x<=12500&&p.z<=19500&&p.y<=EXPLORE_CEILING);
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

test('grab pan keeps the picked ground point under the cursor within a pixel across altitudes and mountains', () => {
  const width = 1440;
  const height = 900;
  const aspect = width / height;
  const fov = 48;
  const flat = () => 40;
  const hills = (x, z) => 40 + Math.max(0, 180 * Math.exp(-((x - 400) ** 2 + (z + 600) ** 2) / (900 * 900)));

  const cases = [
    { name: 'aerial city', pos: { x: 0, y: 920, z: 0 }, yaw: 25, pitch: -42, ground: flat, x0: 680, y0: 480, x1: 910, y1: 380 },
    { name: 'outlook hills', pos: { x: 200, y: 460, z: 200 }, yaw: -15, pitch: -22, ground: hills, x0: 760, y0: 540, x1: 520, y1: 620 },
    { name: 'street city', pos: { x: 0, y: 85, z: 0 }, yaw: 0, pitch: -10, ground: flat, x0: 720, y0: 600, x1: 860, y1: 660 },
  ];

  for (const c of cases) {
    const p = { ...c.pos };
    const ndc0X = (c.x0 / width) * 2 - 1;
    const ndc0Y = 1 - (c.y0 / height) * 2;
    const state = startGrabPan(p, c.yaw, c.pitch, fov, aspect, ndc0X, ndc0Y, c.x0, c.y0, c.ground);
    assert.equal(state.pinned, true, `${c.name} should pin ground anchor`);
    const anchor = { x: state.anchorX, y: state.anchorY, z: state.anchorZ };

    const ndc1X = (c.x1 / width) * 2 - 1;
    const ndc1Y = 1 - (c.y1 / height) * 2;
    const vel = stepGrabPan(p, state, c.yaw, c.pitch, fov, aspect, ndc1X, ndc1Y, c.x1, c.y1, height, 0.016, c.ground);
    assert.ok(Number.isFinite(vel.vx) && Number.isFinite(vel.vz));

    const proj = projectPointToNdc(anchor, p, c.yaw, c.pitch, fov, aspect);
    const pxX = ((proj.ndcX + 1) / 2) * width;
    const pxY = ((1 - proj.ndcY) / 2) * height;
    const errPx = Math.hypot(pxX - c.x1, pxY - c.y1);
    assert.ok(errPx < 0.5, `${c.name}: expected anchor within 0.5px, got ${errPx.toFixed(4)}px`);
  }
});

test('grab pan limits speed smoothly near and above the horizon with zero NaN and frame-independent inertia', () => {
  const width = 1280;
  const height = 720;
  const aspect = width / height;
  const fov = 50;
  const ground = () => 40;

  // Start in sky above horizon and drag across horizon without NaN or huge leaps.
  const skyPos = { x: 0, y: 240, z: 0 };
  const skyState = startGrabPan(skyPos, 0, -5, fov, aspect, 0, 0.8, 640, 72, ground);
  assert.equal(skyState.pinned, false);
  const vel = stepGrabPan(skyPos, skyState, 0, -5, fov, aspect, 0.2, 0.5, 768, 180, height, 0.016, ground);
  assert.ok(Number.isFinite(skyPos.x) && Number.isFinite(skyPos.y) && Number.isFinite(skyPos.z));
  assert.ok(Math.hypot(skyPos.x, skyPos.z) < 2500, 'horizon drag never leaps');

  // Dragging from ground up across the horizon stays finite and bounded.
  const p = { x: 0, y: 240, z: 0 };
  const st = startGrabPan(p, 0, -15, fov, aspect, 0, -0.2, 640, 432, ground);
  const v2 = stepGrabPan(p, st, 0, -15, fov, aspect, 0, 0.65, 640, 126, height, 0.016, ground);
  assert.ok(Number.isFinite(p.x) && Number.isFinite(p.z) && Number.isFinite(v2.vx) && Number.isFinite(v2.vz));
  assert.ok(Math.hypot(p.x, p.z) < 4000, 'crossing horizon stays smoothly bounded');

  // Frame-rate-independent inertia and reduced motion disable.
  const a = { ...skyPos };
  const b = { ...skyPos };
  const va = { ...vel };
  const vb = { ...vel };
  stepExplorerInertia(a, va, 0.1, false, ground);
  for (let i = 0; i < 10; i++) stepExplorerInertia(b, vb, 0.01, false, ground);
  assert.ok(Math.abs(a.x - b.x) < 1e-6);
  assert.ok(Math.abs(a.z - b.z) < 1e-6);

  const c = { ...skyPos };
  const vc = { ...vel };
  assert.equal(stepExplorerInertia(c, vc, 0.1, true, ground), false);
  assert.equal(c.x, skyPos.x);
  assert.equal(vc.vx, 0);
});

test('screen-centre pivot orbit keeps pivot fixed at screen centre, follows Google Maps sign, and clamps cleanly', () => {
  const width = 1440;
  const height = 900;
  const aspect = width / height;
  const fov = 48;
  const ground = () => 40;

  const pose = { x: 0, y: 500, z: 600, yaw: 0, pitch: -35 };
  const orbit = startOrbitPivot(pose, ground);
  const pivot = { x: orbit.pivotX, y: orbit.pivotY, z: orbit.pivotZ };

  // Foreground point between camera and pivot should move right on screen when dragging right.
  const fg = {
    x: (pose.x + pivot.x) * 0.5,
    y: pivot.y,
    z: (pose.z + pivot.z) * 0.5,
  };
  const fgBefore = projectPointToNdc(fg, pose, pose.yaw, pose.pitch, fov, aspect);

  // Drag right (+180px): bearing increases and foreground moves right.
  dragOrbitPivot(pose, orbit, 180, 0, width, height, 0.016, ground);
  assert.ok(pose.yaw > 10, 'dragging right increases yaw');
  const fgAfter = projectPointToNdc(fg, pose, pose.yaw, pose.pitch, fov, aspect);
  assert.ok(fgAfter.ndcX > fgBefore.ndcX, 'dragging right makes foreground follow the hand to the right');

  // Drag down (+160px): tilts toward straight down (pitch more negative).
  const pitchBeforeDown = pose.pitch;
  dragOrbitPivot(pose, orbit, 0, 160, width, height, 0.016, ground);
  assert.ok(pose.pitch < pitchBeforeDown, 'dragging down tilts toward straight down');

  // Pivot stays at exact screen centre throughout arbitrary combined drags.
  for (const [dx, dy] of [[240, -90], [-320, 140], [150, 260], [-180, -300]]) {
    dragOrbitPivot(pose, orbit, dx, dy, width, height, 0.016, ground);
    const proj = projectPointToNdc(pivot, pose, pose.yaw, pose.pitch, fov, aspect);
    const errPx = Math.hypot((proj.ndcX * width) / 2, (proj.ndcY * height) / 2);
    assert.ok(errPx < 0.05, `pivot drifted ${errPx.toFixed(4)}px from screen centre`);
    assert.ok(pose.pitch >= ORBIT_PITCH_MIN && pose.pitch <= ORBIT_PITCH_MAX);
  }

  // Extreme drags clamp cleanly at -88° and -5°.
  dragOrbitPivot(pose, orbit, 0, 5000, width, height, 0.016, ground);
  assert.equal(pose.pitch, ORBIT_PITCH_MIN);
  dragOrbitPivot(pose, orbit, 0, -5000, width, height, 0.016, ground);
  assert.equal(pose.pitch, ORBIT_PITCH_MAX);
});

test('orbit over mountains keeps terrain clearance without pivot jumping and handles upward street views without snapping', () => {
  const width = 1280;
  const height = 720;
  const aspect = width / height;
  const fov = 50;
  // Steep hill to the west of the pivot.
  const mountain = (x, z) => 40 + (x < -100 ? Math.min(350, (-x - 100) * 0.6) : 0) + (z > 900 ? 80 : 0);

  const pose = { x: 0, y: 260, z: 360, yaw: 0, pitch: -28 };
  const orbit = startOrbitPivot(pose, mountain);
  const pivot = { x: orbit.pivotX, y: orbit.pivotY, z: orbit.pivotZ };

  // Swing camera around behind the steep western hill while trying to tilt toward horizon.
  for (let i = 0; i < 8; i++) {
    dragOrbitPivot(pose, orbit, 120, -40, width, height, 0.016, mountain);
    assert.ok(pose.y >= mountain(pose.x, pose.z) + 25 - 1e-6, 'terrain clearance maintained');
    const proj = projectPointToNdc(pivot, pose, pose.yaw, pose.pitch, fov, aspect);
    const errPx = Math.hypot((proj.ndcX * width) / 2, (proj.ndcY * height) / 2);
    assert.ok(errPx < 0.1, `pivot must not jump on terrain clearance (err=${errPx.toFixed(4)}px)`);
  }

  // Upward-looking street-level view must not snap when orbit starts.
  const street = { x: 0, y: 85, z: 0, yaw: 15, pitch: 12 };
  const flat = () => 40;
  const streetOrbit = startOrbitPivot(street, flat);
  assert.equal(streetOrbit.phase, 'leveling');
  applyOrbitDelta(street, streetOrbit, 0, 0, flat);
  assert.equal(street.pitch, 12, 'zero-delta start never snaps pitch');
  assert.ok(Math.hypot(street.x, street.z) < 1e-6, 'zero-delta start never snaps position');

  // Dragging down smoothly transitions into locked ground-pivot orbit.
  applyOrbitDelta(street, streetOrbit, 5, -20, flat);
  assert.equal(streetOrbit.phase, 'orbit');
  assert.ok(street.pitch <= ORBIT_PITCH_MAX);

  // Orbit inertia is frame-rate-independent, keeps pivot centered, and stops under reduced motion.
  const aPose = { x: 0, y: 500, z: 600, yaw: 0, pitch: -35 };
  const aOrbit = startOrbitPivot(aPose, flat);
  dragOrbitPivot(aPose, aOrbit, 120, 40, width, height, 0.05, flat);
  const bPose = { ...aPose };
  const bOrbit = { ...aOrbit };
  const pivotA = { x: aOrbit.pivotX, y: aOrbit.pivotY, z: aOrbit.pivotZ };

  stepOrbitInertia(aPose, aOrbit, 0.1, false, flat);
  for (let i = 0; i < 10; i++) stepOrbitInertia(bPose, bOrbit, 0.01, false, flat);
  assert.ok(Math.abs(aPose.yaw - bPose.yaw) < 1e-6);
  assert.ok(Math.abs(aPose.pitch - bPose.pitch) < 1e-6);
  const projInertia = projectPointToNdc(pivotA, aPose, aPose.yaw, aPose.pitch, fov, aspect);
  assert.ok(Math.hypot((projInertia.ndcX * width) / 2, (projInertia.ndcY * height) / 2) < 0.05);

  const reducedPose = { ...aPose };
  const reducedOrbit = { ...aOrbit };
  assert.equal(stepOrbitInertia(reducedPose, reducedOrbit, 0.1, true, flat), false);
  assert.equal(reducedPose.yaw, aPose.yaw);
  assert.equal(reducedOrbit.vyaw, 0);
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

test('zoomExplorerTowardRay stops zoom-out at EXPLORE_CEILING without sliding backwards', () => {
  assert.equal(EXPLORE_CEILING, 12000);
  const ground = () => 50;
  const ray = { x: 0, y: -0.5, z: -0.866 };

  const atCeiling = { x: 0, y: EXPLORE_CEILING, z: 0 };
  zoomExplorerTowardRay(atCeiling, ray, 0.7, ground);
  assert.deepEqual(atCeiling, { x: 0, y: EXPLORE_CEILING, z: 0 });

  const nearCeiling = { x: 0, y: EXPLORE_CEILING - 100, z: 0 };
  zoomExplorerTowardRay(nearCeiling, ray, 0.3, ground);
  assert.ok(
    nearCeiling.y <= EXPLORE_CEILING && nearCeiling.y >= EXPLORE_CEILING - 1,
    `expected y in [${EXPLORE_CEILING - 1}, ${EXPLORE_CEILING}], got ${nearCeiling.y}`,
  );
  const dyMove = nearCeiling.y - (EXPLORE_CEILING - 100);
  const xzMove = Math.hypot(nearCeiling.x, nearCeiling.z);
  assert.ok(Math.abs(xzMove - dyMove * (0.866 / 0.5)) < 1e-6, `expected xzMove=${dyMove * (0.866 / 0.5)}, got ${xzMove}`);

  // A shallow view climbs instead of sliding far backwards.
  const shallow = { x: 0, y: 150, z: 0 };
  const a = -8 * Math.PI / 180;
  zoomExplorerTowardRay(shallow, { x: 0, y: Math.sin(a), z: -Math.cos(a) }, 0.7, ground);
  assert.ok(shallow.y > 150 && shallow.z > 0);
  assert.ok(shallow.z <= (shallow.y - 150) * 1.75 + 1e-9, `slid ${shallow.z} m for ${shallow.y - 150} m of climb`);

  const zoomInAtCeiling = { x: 0, y: EXPLORE_CEILING, z: 0 };
  zoomExplorerTowardRay(zoomInAtCeiling, ray, 2, ground);
  assert.ok(zoomInAtCeiling.z < 0 && zoomInAtCeiling.y < EXPLORE_CEILING);
});
