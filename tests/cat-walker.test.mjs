import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';
import {
  createCatChaseCamera,
  createCatRig,
  createInitialCatState,
  stepCatChaseCamera,
  stepCatWalk,
} from '../src/scripts/hero/cat-walker.ts';
import { createEnv } from '../src/scripts/hero/env.ts';

test('cat walker spawns cleanly outside buildings, walks/sprints/jumps, and resolves solid wall collisions', () => {
  const collider = createBuildingColliderWorld();
  collider.registerPrimitiveSource('test-block', [
    { kind: 'aabb', minX: -4, minY: 0, minZ: -4, maxX: 4, maxY: 20, maxZ: 4 },
  ]);
  const flatGround = () => 12;

  // Spawning inside a building footprint automatically relocates to open street
  const state = createInitialCatState({ x: 0, z: 0 }, 0, flatGround, [-500, -500, 500, 500], collider);
  assert.ok(Math.hypot(state.x, state.z) >= 2.5, `Cat should relocate out of building footprint, got (${state.x}, ${state.z})`);
  assert.equal(state.y, 12);
  assert.equal(state.grounded, true);
  assert.equal(state.pitchDeg, 9, 'Default upward street gaze frames facades & sky overhead');

  // Place cat in open space and walk forward (-Z at yaw 0) + jump
  state.x = 20;
  state.z = 20;
  state.yawDeg = 0;
  for (let i = 0; i < 15; i++) {
    stepCatWalk(state, { forward: 1, turn: 0, lookPitch: 0, sprint: false, jump: i === 0 }, 1 / 30, flatGround, [-500, -500, 500, 500], collider);
  }
  assert.ok(state.z < 19, `Cat must move forward along -Z (z=${state.z})`);
  assert.ok(state.y > 12.1 || state.jumpOffset > 0 || state.gaitPhase > 0, 'Jump & gait advance cleanly');

  // Settle back onto ground
  for (let i = 0; i < 45; i++) {
    stepCatWalk(state, { forward: 0, turn: 0, lookPitch: 0, sprint: false, jump: false }, 1 / 30, flatGround, [-500, -500, 500, 500], collider);
  }
  assert.equal(state.grounded, true);
  assert.ok(Math.abs(state.y - 12) < 0.08, `Cat lands back on street Y=12 (got ${state.y})`);

  // Walking directly into the test building slides/stops outside the wall
  state.x = 0;
  state.z = 5.2;
  state.yawDeg = 0;
  for (let i = 0; i < 30; i++) {
    stepCatWalk(state, { forward: 1, turn: 0, lookPitch: 0, sprint: true, jump: false }, 1 / 30, flatGround, [-500, -500, 500, 500], collider);
  }
  assert.ok(state.z >= 4.2, `Cat must never penetrate building wall at z=4 (got z=${state.z})`);
});

test('cat chase & 34 cm cat-eye cameras look upward cleanly and spring-arm pulls in from walls', () => {
  const collider = createBuildingColliderWorld();
  collider.registerPrimitiveSource('rear-wall', [
    { kind: 'aabb', minX: -5, minY: 0, minZ: 1.0, maxX: 5, maxY: 15, maxZ: 3.0 },
  ]);
  const ground = () => 10;
  const state = createInitialCatState({ x: 0, z: 0 }, 0, ground, [-500, -500, 500, 500]);
  state.x = 0;
  state.z = 0;
  state.y = 10;
  state.pitchDeg = 18;

  // Chase camera behind cat pulls forward of the rear wall at z = 1.0
  const chase = createCatChaseCamera(state, ground, collider);
  assert.ok(chase.z < 1.05, `Spring-arm must prevent camera from clipping behind rear wall z=1.0 (got ${chase.z})`);
  assert.ok(chase.lookY > chase.y, 'Upward street pitch aims above camera eye height');

  // Switch to 1st-person cat-eye (34 cm above street!)
  state.cameraMode = 'first-person';
  stepCatChaseCamera(chase, state, 10, ground, true, collider);
  assert.ok(Math.abs(chase.y - 10.34) < 0.05, `Cat-eye 1st-person sits ~0.34 m above street (got ${chase.y - 10})`);
});

test('createCatRig builds articulated calico voxel cat within lean triangle budget and disposes cleanly', () => {
  const rig = createCatRig(createEnv());
  assert.ok(rig.group instanceof THREE.Group);
  assert.ok(rig.triangleCount >= 200 && rig.triangleCount <= 1200, `Expected compact voxel cat tris (got ${rig.triangleCount})`);
  const state = createInitialCatState({ x: 0, z: 0 }, 45, () => 0);
  state.vx = 3.5;
  state.gaitPhase = 1.1;
  state.tailPhase = 0.8;
  rig.setVisible(true);
  rig.update(state, 1 / 60, false, 1, 1);
  assert.equal(rig.group.visible, true);

  state.cameraMode = 'first-person';
  rig.update(state, 1 / 60, false, 1, 1);
  assert.equal(rig.group.visible, false, 'Cat mesh hides in 1st-person cat-eye view');

  // True-metric proportions at Sapporo (sx = 0.892, sy = 1.0): actor stays uniform 1.18 (no E-W squish)
  // and grounded roof perch keeps contact shadow flush on the roof instead of sinking to ground.
  state.cameraMode = 'chase';
  state.grounded = true;
  state.jumpOffset = 1.2;
  rig.update(state, 1 / 60, false, 0.892, 1.0);
  const actor = rig.group.children[0];
  const shadowDisc = rig.group.getObjectByName('cat-ground-shadow');
  assert.ok(Math.abs(actor.scale.x - 1.18) < 1e-6 && Math.abs(actor.scale.z - 1.18) < 1e-6, 'Cat actor preserves 1:1 proportions at 43N Sapporo');
  assert.ok(shadowDisc && Math.abs(shadowDisc.position.y - 0.03) < 1e-6, 'Roof-grounded cat shadow stays flush at y=0.03');

  // Sapporo E-W vs N-S true-metric travel distance parity
  const eastCat = createInitialCatState({ x: 0, z: 0 }, 90, () => 0);
  const northCat = createInitialCatState({ x: 0, z: 0 }, 0, () => 0);
  for (let i = 0; i < 60; i++) {
    stepCatWalk(eastCat, { forward: 1, turn: 0, lookPitch: 0, sprint: false, jump: false }, 1 / 60, () => 0, undefined, undefined, 0.892, 1.0);
    stepCatWalk(northCat, { forward: 1, turn: 0, lookPitch: 0, sprint: false, jump: false }, 1 / 60, () => 0, undefined, undefined, 0.892, 1.0);
  }
  const eastMetres = Math.abs(eastCat.x) * 0.892;
  const northMetres = Math.abs(northCat.z) * 1.0;
  assert.ok(Math.abs(eastMetres - northMetres) < 0.05, `Expected symmetric E-W (${eastMetres.toFixed(2)}m) vs N-S (${northMetres.toFixed(2)}m) speed at 43N`);

  rig.dispose();
});
