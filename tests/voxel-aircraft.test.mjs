import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { AIRLINER_GEAR_HEIGHT } from '../src/scripts/hero/airliner-flight.ts';
import {
  buildVoxelBirdRig,
  buildVoxelAirlinerRig,
  buildAmbientVoxelEagleParts,
} from '../src/scripts/hero/voxel/voxel-aircraft.ts';

function collectMeshes(root) {
  const meshes = [];
  root.traverse((obj) => {
    if (obj.isMesh || obj.isInstancedMesh) meshes.push(obj);
  });
  return meshes;
}

function triangleCount(mesh) {
  const geo = mesh.geometry;
  const count = geo.index ? geo.index.count / 3 : geo.attributes.position.count / 3;
  return mesh.isInstancedMesh ? count * mesh.count : count;
}

function assertOrthogonalNormals(mesh, label) {
  const nrm = mesh.geometry.attributes.normal;
  assert.ok(nrm, `${label}: missing normal attribute`);
  for (let i = 0; i < nrm.count; i++) {
    const nx = nrm.getX(i);
    const ny = nrm.getY(i);
    const nz = nrm.getZ(i);
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(len - 1) < 1e-4, `${label}: non-unit normal at ${i}: (${nx},${ny},${nz})`);
    const ax = Math.abs(nx);
    const ay = Math.abs(ny);
    const az = Math.abs(nz);
    const maxA = Math.max(ax, ay, az);
    const sumOther = ax + ay + az - maxA;
    assert.ok(
      Math.abs(maxA - 1) < 1e-4 && sumOther < 1e-4,
      `${label}: non-orthogonal voxel normal at ${i}: (${nx},${ny},${nz})`,
    );
  }
}

function assertNoNaNTransforms(root, label) {
  root.updateMatrixWorld(true);
  root.traverse((obj) => {
    for (const v of [obj.position.x, obj.position.y, obj.position.z, obj.rotation.x, obj.rotation.y, obj.rotation.z]) {
      assert.ok(Number.isFinite(v), `${label}: non-finite transform on ${obj.name || obj.type}: ${v}`);
    }
    const m = obj.matrixWorld.elements;
    for (let i = 0; i < 16; i++) {
      assert.ok(Number.isFinite(m[i]), `${label}: non-finite matrixWorld[${i}] on ${obj.name || obj.type}`);
    }
  });
}

function countConnectedComponents6(occupiedSet) {
  const visited = new Set();
  const dirs = [
    [1, 0, 0], [-1, 0, 0],
    [0, 1, 0], [0, -1, 0],
    [0, 0, 1], [0, 0, -1],
  ];
  let components = 0;
  for (const key of occupiedSet) {
    if (visited.has(key)) continue;
    components++;
    const queue = [key];
    visited.add(key);
    while (queue.length > 0) {
      const cur = queue.pop();
      const [x, y, z] = cur.split(',').map(Number);
      for (const [dx, dy, dz] of dirs) {
        const nk = `${x + dx},${y + dy},${z + dz}`;
        if (occupiedSet.has(nk) && !visited.has(nk)) {
          visited.add(nk);
          queue.push(nk);
        }
      }
    }
  }
  return components;
}

function gridOccupiedKeys(grid, offset = [0, 0, 0]) {
  const keys = new Set();
  const [ox, oy, oz] = offset;
  for (let y = 0; y < grid.ny; y++) {
    for (let z = 0; z < grid.nz; z++) {
      for (let x = 0; x < grid.nx; x++) {
        if (grid.get(x, y, z) !== 0) {
          keys.add(`${x + ox},${y + oy},${z + oz}`);
        }
      }
    }
  }
  return keys;
}

function makeBirdState(overrides = {}) {
  return {
    x: 0, y: 120, z: 0,
    yawDeg: 0, pitchDeg: 0, bankDeg: 0,
    speed: 22, swoopSpeed: 0, boostBlend: 0,
    flapPhase: 0, flapAmp: 0,
    vx: 0, vy: 0, vz: -22,
    phase: 'flying',
    thermalLift: 0,
    diveTuck: 0, spreadBrake: 0, tailFan: 0.3, tailPitch: 0, wingLoad: 0.2,
    perchBlend: 0, phaseTime: 0, smoothBuildingHeight: 0,
    rollDir: 0, rollProgress: 0, visualRollDeg: 0,
    ...overrides,
  };
}

function makeAirlinerState(overrides = {}) {
  return {
    x: 0, y: 200, z: 0,
    yawDeg: 0, pitchDeg: 0, bankDeg: 0,
    speed: 128, vx: 0, vy: 0, vz: -128,
    phase: 'flying',
    throttle: 0.64, engineN1: 0.64,
    flaps: 0, flapsDeploy: 0,
    gearDown: false, gearDeploy: 0,
    spoilers: 0, reverser: 0,
    aileron: 0, elevator: 0, rudder: 0,
    stallWarning: false, gearWarning: false,
    wheelAgl: 195.8, verticalSpeedMps: 0,
    activeRunwayId: 'itm-32L', touchdown: null, justTouchedDown: false,
    gearSquat: 0, fanPhase: 0,
    cameraMode: 'chase', assistEnabled: false, runwayRemainingM: 2500,
    ...overrides,
  };
}

test('buildVoxelBirdRig: orthogonal normals, triangle budget, rigid-bone animations, dispose', () => {
  const env = createEnv();
  const voxelLights = new VoxelLightRig();
  const rig = buildVoxelBirdRig(env, voxelLights);

  assert.equal(rig.group.visible, false);
  rig.setVisible(true);
  assert.equal(rig.group.visible, true);

  const meshes = collectMeshes(rig.group);
  const voxelMeshes = meshes.filter((m) => m.geometry.attributes.aVoxel);
  assert.ok(voxelMeshes.length >= 10, `expected >=10 articulated voxel meshes, got ${voxelMeshes.length}`);

  let totalTris = 0;
  let playerTris = 0;
  for (const m of voxelMeshes) {
    assertOrthogonalNormals(m, m.name || 'eagle-part');
    const t = triangleCount(m);
    totalTris += t;
    if (!m.isInstancedMesh) playerTris += t;
  }
  console.log(`[voxel-bird] player=${playerTris} tris, total(+5 flock)=${totalTris} tris, voxelMeshes=${voxelMeshes.length}`);
  assert.ok(totalTris > 500 && totalTris <= 20000, `eagle tri budget exceeded: ${totalTris}`);

  // Wingtip span check in neutral pose
  const lOuter = rig.group.getObjectByName('eagle-left-outer-wing');
  const rOuter = rig.group.getObjectByName('eagle-right-outer-wing');
  const tailF0 = rig.group.getObjectByName('eagle-tail-feather-0');
  const tailF4 = rig.group.getObjectByName('eagle-tail-feather-4');
  const lInner = rig.group.getObjectByName('eagle-left-inner-wing');
  const legs = rig.group.getObjectByName('eagle-legs');
  assert.ok(lOuter && rOuter && tailF0 && tailF4 && lInner && legs);

  const flat = () => 0;
  const cam = new THREE.Vector3(0, 122, 12);

  // 1. Cruise soaring
  rig.update(makeBirdState({ flapAmp: 0, tailFan: 0.2 }), 0.016, flat, false, cam, 1);
  assertNoNaNTransforms(rig.group, 'eagle-cruise');
  const cruiseTailFan = Math.abs(tailF4.rotation.y - tailF0.rotation.y);
  const cruiseLegPitch = legs.rotation.x;

  // 2. Hard banking climb (activates wingtip vapour trail)
  for (let i = 0; i < 6; i++) {
    rig.update(makeBirdState({ x: i * 1.2, z: -i * 2.0, bankDeg: 58, boostBlend: 1, speed: 45, flapAmp: 1, flapPhase: i * 0.8 }), 0.03, flat, false, cam, 1);
  }
  assertNoNaNTransforms(rig.group, 'eagle-bank-climb');
  const trail = rig.group.getObjectByName('bird-wingtip-trails');
  assert.ok(trail && trail.visible, 'expected wingtip trails visible during hard banking boost');

  // 3. Fast dive stoop
  rig.update(makeBirdState({ pitchDeg: -45, diveTuck: 1.0, speed: 55, flapAmp: 0 }), 0.016, flat, false, cam, 1);
  assertNoNaNTransforms(rig.group, 'eagle-dive');
  const diveWingSweep = lInner.rotation.y;
  assert.ok(diveWingSweep > 0.25, `expected wings swept back in dive, got ${diveWingSweep}`);

  // 4. Landing flare (tail fans wider, legs extend forward)
  rig.update(makeBirdState({ phase: 'flaring', spreadBrake: 1, tailFan: 1, tailPitch: -0.8 }), 0.016, flat, false, cam, 1);
  assertNoNaNTransforms(rig.group, 'eagle-flare');
  const flareTailFan = Math.abs(tailF4.rotation.y - tailF0.rotation.y);
  assert.ok(flareTailFan > cruiseTailFan + 0.3, `expected tail fan widen on flare (${flareTailFan} vs ${cruiseTailFan})`);
  assert.ok(legs.rotation.x > cruiseLegPitch + 0.8, `expected legs reach forward on flare (${legs.rotation.x} vs ${cruiseLegPitch})`);

  // 5. Perched / landed (wings fold upright, trails hide)
  rig.update(makeBirdState({ phase: 'landed', perchBlend: 1, speed: 0, vx: 0, vy: 0, vz: 0 }), 0.016, flat, false, cam, 1);
  assertNoNaNTransforms(rig.group, 'eagle-perched');
  assert.ok(lInner.rotation.y > 0.9, `expected folded wings when perched, got ${lInner.rotation.y}`);
  assert.equal(trail.visible, false, 'expected wingtip trails hidden when perched');

  // 6. Barrel roll
  rig.update(makeBirdState({ rollDir: 1, rollProgress: 0.5, visualRollDeg: 180, speed: 35 }), 0.016, flat, false, cam, 1);
  assertNoNaNTransforms(rig.group, 'eagle-roll');

  rig.setVisible(false);
  rig.dispose();
});

test('ambient voxel companion eagles: 6-connected rigid parts, 2-joint wing articulation, fade cycle, thermal flight, lean tris', () => {
  // 1. Strict 6-connectivity (face-adjacent) per bone part AND across combined bind-pose union
  const { parts } = buildAmbientVoxelEagleParts();
  assert.equal(parts.length, 5, 'expected 5 rigid bone parts (body + 2x inner/outer wings)');
  const combined = new Set();
  for (const part of parts) {
    const keys = gridOccupiedKeys(part.grid);
    assert.ok(keys.size > 10, `${part.name}: expected populated voxel part, got ${keys.size}`);
    const comps = countConnectedComponents6(keys);
    assert.equal(comps, 1, `${part.name}: found ${comps} disconnected voxel components (floating cubes!)`);
    for (const k of gridOccupiedKeys(part.grid, part.gridOffset)) combined.add(k);
  }
  const combinedComps = countConnectedComponents6(combined);
  assert.equal(combinedComps, 1, `combined companion eagle has ${combinedComps} disconnected components`);

  // 2. InstancedMesh geometry, orthogonal normals, bone/instance attributes, palette & lean triangle budget
  const env = createEnv();
  const voxelLights = new VoxelLightRig();
  const rig = buildVoxelBirdRig(env, voxelLights);
  rig.setVisible(true);

  const flockMesh = rig.group.getObjectByName('ambient-birds');
  assert.ok(flockMesh && flockMesh.isInstancedMesh, 'expected ambient-birds InstancedMesh');
  assert.equal(flockMesh.count, 5, 'expected 5 ambient companion eagles');

  const geo = flockMesh.geometry;
  assertOrthogonalNormals(flockMesh, 'ambient-birds');

  const singleTris = geo.index ? geo.index.count / 3 : geo.attributes.position.count / 3;
  const totalFlockTris = triangleCount(flockMesh);
  console.log(`[voxel-flock] singleEagle=${singleTris} tris, 5x instanced=${totalFlockTris} tris, occupiedVoxels=${combined.size}`);
  assert.ok(singleTris >= 180 && singleTris <= 1500, `expected lean sculpted companion eagle tris (180..1500), got ${singleTris}`);

  // Bounding box check (~2.4..2.8 m unscaled span, ~1.6..2.0 m length)
  const box = geo.boundingBox;
  assert.ok(box, 'expected boundingBox on flock geometry');
  const unscaledSpan = box.max.x - box.min.x;
  const unscaledLen = box.max.z - box.min.z;
  assert.ok(unscaledSpan >= 2.3 && unscaledSpan <= 2.9, `expected companion unscaled span ~2.6 m, got ${unscaledSpan.toFixed(2)}`);
  assert.ok(unscaledLen >= 1.5 && unscaledLen <= 2.1, `expected companion unscaled length ~1.8 m, got ${unscaledLen.toFixed(2)}`);

  // Per-vertex aBone (all 5 rigid bones 0..4 present)
  const aBone = geo.attributes.aBone;
  assert.ok(aBone && aBone.itemSize === 1, 'expected per-vertex aBone attribute');
  const seenBones = new Set();
  for (let i = 0; i < aBone.count; i++) {
    const b = aBone.getX(i);
    assert.ok(Number.isInteger(b) && b >= 0 && b <= 4, `unexpected aBone value ${b} at vertex ${i}`);
    seenBones.add(b);
  }
  assert.deepEqual([...seenBones].sort(), [0, 1, 2, 3, 4], 'expected all 5 rigid bones (body + 4 wing segments)');

  // Per-instance attributes iOpacity, iPhase, iFlap
  const iOpacity = geo.attributes.iOpacity;
  const iPhase = geo.attributes.iPhase;
  const iFlap = geo.attributes.iFlap;
  assert.ok(iOpacity?.isInstancedBufferAttribute && iOpacity.count === 5, 'expected instanced iOpacity');
  assert.ok(iPhase?.isInstancedBufferAttribute && iPhase.count === 5, 'expected instanced iPhase');
  assert.ok(iFlap?.isInstancedBufferAttribute && iFlap.count === 5, 'expected instanced iFlap');

  // Plumage palette richness check (warm buff / pale tail base / golden nape / yellow beak, not mud-black)
  const aColor = geo.attributes.aColor;
  let warmBrightVerts = 0;
  let beakGoldVerts = 0;
  for (let i = 0; i < aColor.count; i++) {
    const r = aColor.getX(i);
    const g = aColor.getY(i);
    const b = aColor.getZ(i);
    if (r >= 0.28 && g >= 0.20 && b >= 0.14) warmBrightVerts++;
    if (r >= 0.45 && g >= 0.22 && b <= 0.10) beakGoldVerts++;
  }
  assert.ok(warmBrightVerts > 20, `expected warm buff/tailBase plumage vertices, got ${warmBrightVerts}`);
  assert.ok(beakGoldVerts > 10, `expected golden nape / yellow beak vertices, got ${beakGoldVerts}`);

  // Shader contract check: rigid articulation + uniform control flow before discard + uFlockSkyLift
  const mat = flockMesh.material;
  assert.equal(mat.transparent, true, 'flock material should support smooth iOpacity alpha fade');
  assert.equal(mat.depthWrite, true, 'flock material should keep depthWrite for clean 3D voxel sorting');
  assert.ok(mat.uniforms.uFlockSkyLift && mat.uniforms.uFlockSkyLift.value > 0, 'expected positive uFlockSkyLift uniform');
  for (const sym of ['aBone', 'iPhase', 'iFlap', 'iOpacity', 'rotZ']) {
    assert.ok(mat.vertexShader.includes(sym), `flock vertexShader missing ${sym}`);
  }
  const frag = mat.fragmentShader;
  const idxFwidth = frag.indexOf('fwidth(');
  const idxShadow = frag.indexOf('sunShadow(');
  const idxShade = frag.indexOf('shadeVoxelSurface(');
  const idxDiscard = frag.indexOf('discard;');
  assert.ok(idxFwidth >= 0 && idxShadow >= 0 && idxShade >= 0 && idxDiscard >= 0, 'expected VOXEL_SHADE_GLSL + discard in flock fragmentShader');
  assert.ok(idxFwidth < idxDiscard && idxShadow < idxDiscard && idxShade < idxDiscard, 'fwidth/sunShadow/shadeVoxelSurface must run in uniform control flow BEFORE discard');

  // 3. Dynamic flight behavior across a full 32 s patrol cycle (glides, wingbeat bursts, fade in/out, scale & distance)
  const flat = () => 0;
  const cam = new THREE.Vector3(0, 122, 12);
  const mat4 = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');

  const minOp = new Float32Array(5).fill(1);
  const maxOp = new Float32Array(5).fill(0);
  const minFlap = new Float32Array(5).fill(1);
  const maxFlap = new Float32Array(5).fill(0);
  const prevPhase = new Float32Array(5).fill(-Infinity);
  let minDist = Infinity;
  let maxDist = 0;

  // Step 34 seconds in 0.1 s ticks
  for (let step = 0; step < 340; step++) {
    const state = makeBirdState({ x: 0, y: 120, z: -step * 2.2, vx: 0, vy: 0, vz: -22 });
    rig.update(state, 0.1, flat, false, cam, 1);

    for (let i = 0; i < 5; i++) {
      const op = iOpacity.getX(i);
      const ph = iPhase.getX(i);
      const fl = iFlap.getX(i);
      assert.ok(op >= 0 && op <= 1, `iOpacity out of range: ${op}`);
      assert.ok(ph > prevPhase[i], `iPhase did not advance monotonically for bird ${i}`);
      prevPhase[i] = ph;
      if (op < minOp[i]) minOp[i] = op;
      if (op > maxOp[i]) maxOp[i] = op;
      if (fl < minFlap[i]) minFlap[i] = fl;
      if (fl > maxFlap[i]) maxFlap[i] = fl;

      flockMesh.getMatrixAt(i, mat4);
      mat4.decompose(pos, quat, scl);
      assert.ok(scl.x >= 0.56 && scl.x <= 0.76, `unexpected companion scale ${scl.x.toFixed(3)} for bird ${i}`);
      const dist = Math.hypot(pos.x - state.x, pos.y - state.y, pos.z - state.z);
      if (dist < minDist) minDist = dist;
      if (dist > maxDist) maxDist = dist;
      euler.setFromQuaternion(quat, 'YXZ');
      assert.ok(Math.abs(euler.z) <= 0.52, `excessive bank angle ${euler.z.toFixed(3)} on bird ${i}`);
    }
  }

  for (let i = 0; i < 5; i++) {
    assert.ok(minOp[i] < 0.05 && maxOp[i] > 0.95, `bird ${i} should fade smoothly out & in over cycle (got ${minOp[i].toFixed(2)}..${maxOp[i].toFixed(2)})`);
    assert.ok(minFlap[i] <= 0.16 && maxFlap[i] >= 0.65, `bird ${i} should alternate glides & active wingbeat bursts (got ${minFlap[i].toFixed(2)}..${maxFlap[i].toFixed(2)})`);
  }
  assert.ok(minDist >= 38 && maxDist <= 98, `expected graceful orbit distance envelope ~42..92 m, got ${minDist.toFixed(1)}..${maxDist.toFixed(1)} m`);

  // 4. Climb/dive pitch tracks vertical velocity smoothly
  let climbPitchSum = 0;
  for (let s = 0; s < 15; s++) {
    rig.update(makeBirdState({ vy: 12, vz: -22 }), 0.1, flat, false, cam, 1);
  }
  for (let i = 0; i < 5; i++) {
    flockMesh.getMatrixAt(i, mat4);
    mat4.decompose(pos, quat, scl);
    euler.setFromQuaternion(quat, 'YXZ');
    climbPitchSum += euler.x;
  }
  let divePitchSum = 0;
  for (let s = 0; s < 15; s++) {
    rig.update(makeBirdState({ vy: -12, vz: -22 }), 0.1, flat, false, cam, 1);
  }
  for (let i = 0; i < 5; i++) {
    flockMesh.getMatrixAt(i, mat4);
    mat4.decompose(pos, quat, scl);
    euler.setFromQuaternion(quat, 'YXZ');
    divePitchSum += euler.x;
  }
  assert.ok(climbPitchSum / 5 > 0.08, `expected positive climb pitch during ascent, got ${(climbPitchSum / 5).toFixed(3)}`);
  assert.ok(divePitchSum / 5 < -0.08, `expected negative dive pitch during descent, got ${(divePitchSum / 5).toFixed(3)}`);

  // 5. Reduced motion freezes wingbeats and holds steady semi-transparent soaring posture
  rig.update(makeBirdState(), 0.05, flat, true, cam, 1);
  for (let i = 0; i < 5; i++) {
    assert.equal(iFlap.getX(i), 0, `expected iFlap=0 under reducedMotion for bird ${i}`);
    assert.ok(Math.abs(iOpacity.getX(i) - 0.55) < 1e-4, `expected steady iOpacity=0.55 under reducedMotion for bird ${i}`);
  }

  rig.setVisible(false);
  rig.dispose();
});

test('buildVoxelAirlinerRig: exact 787-8 proportions, gear contact, orthogonal normals, budget, animations, dispose', () => {
  const env = createEnv();
  const voxelLights = new VoxelLightRig();
  const rig = buildVoxelAirlinerRig(env, voxelLights);

  assert.equal(rig.group.visible, false);
  rig.setVisible(true);

  const meshes = collectMeshes(rig.group);
  const voxelMeshes = meshes.filter((m) => m.geometry.attributes.aVoxel);
  assert.ok(voxelMeshes.length >= 16, `expected >=16 voxel airliner meshes, got ${voxelMeshes.length}`);

  let totalTris = 0;
  for (const m of voxelMeshes) {
    assertOrthogonalNormals(m, m.name || 'airliner-part');
    totalTris += triangleCount(m);
  }
  console.log(`[voxel-787-8] total=${totalTris} tris, voxelMeshes=${voxelMeshes.length}`);
  assert.ok(totalTris > 1500 && totalTris <= 120000, `787-8 tri budget exceeded: ${totalTris}`);

  // Dimension checks (fuselage length ~57 m, wingspan ~60 m)
  const fuse = rig.group.getObjectByName('airliner-fuselage');
  const wingL = rig.group.getObjectByName('airliner-wing-l');
  const wingR = rig.group.getObjectByName('airliner-wing-r');
  const nacL = rig.group.getObjectByName('airliner-nacelle-l');
  const noseGearMesh = rig.group.getObjectByName('airliner-nose-gear-mesh');
  const mainGearL = rig.group.getObjectByName('airliner-main-gear-l');
  assert.ok(fuse && wingL && wingR && nacL && noseGearMesh && mainGearL);

  const fuseBox = fuse.geometry.boundingBox;
  const fuseLen = fuseBox.max.z - fuseBox.min.z;
  assert.ok(fuseLen >= 55 && fuseLen <= 59, `expected 787-8 length ~56.7 m, got ${fuseLen.toFixed(2)}`);

  const wingSpan = wingR.geometry.boundingBox.max.x - wingL.geometry.boundingBox.min.x;
  assert.ok(wingSpan >= 58 && wingSpan <= 62, `expected 787-8 wingspan ~60.1 m, got ${wingSpan.toFixed(2)}`);

  // Verify always-lit nav light emissive voxels exist on both wingtips (aVoxel.w < -2.0)
  const hasAlwaysLit = (mesh) => {
    const v = mesh.geometry.attributes.aVoxel;
    for (let i = 0; i < v.count; i++) {
      if (v.getW(i) < -2.0) return true;
    }
    return false;
  };
  assert.ok(hasAlwaysLit(wingL), 'expected always-lit port nav red voxel on left wing');
  assert.ok(hasAlwaysLit(wingR), 'expected always-lit starboard nav green voxel on right wing');

  // Verify night-modulated cabin window emissive voxels exist on fuselage (aVoxel.w > 0.5)
  const fuseV = fuse.geometry.attributes.aVoxel;
  let hasCabinGlow = false;
  for (let i = 0; i < fuseV.count; i++) {
    if (fuseV.getW(i) > 0.5) { hasCabinGlow = true; break; }
  }
  assert.ok(hasCabinGlow, 'expected night-glowing cabin window voxels on fuselage');

  // Verify landing gear tire contact matches AIRLINER_GEAR_HEIGHT (4.20 m) & nacelle clears runway
  rig.update(makeAirlinerState({ x: 0, y: AIRLINER_GEAR_HEIGHT, z: 0, gearDown: true, gearDeploy: 1, gearSquat: 0 }), 0.016, false);
  rig.group.updateMatrixWorld(true);
  const noseBoxW = new THREE.Box3().setFromObject(noseGearMesh);
  const mainBoxW = new THREE.Box3().setFromObject(mainGearL);
  const nacBoxW = new THREE.Box3().setFromObject(nacL);
  console.log(`[voxel-787-8] runway deck y=0: noseTireMinY=${noseBoxW.min.y.toFixed(3)}, mainTireMinY=${mainBoxW.min.y.toFixed(3)}, nacelleMinY=${nacBoxW.min.y.toFixed(3)}`);
  assert.ok(Math.abs(noseBoxW.min.y) < 0.05, `nose tire should rest on runway y=0, got ${noseBoxW.min.y}`);
  assert.ok(Math.abs(mainBoxW.min.y) < 0.05, `main gear bogie should rest on runway y=0, got ${mainBoxW.min.y}`);
  assert.ok(nacBoxW.min.y > 0.4, `engine nacelle should clear runway cleanly, got ${nacBoxW.min.y}`);

  // Verify articulated controls, fans, reversers, gear retraction, and touchdown tire smoke
  const fanL = rig.group.getObjectByName('airliner-fan-l');
  const revL = rig.group.getObjectByName('airliner-reverser-l');
  const flapL = rig.group.getObjectByName('airliner-flap-l').parent;
  const spL = rig.group.getObjectByName('airliner-spoiler-l').parent;
  const rud = rig.group.getObjectByName('airliner-rudder');
  const smoke = rig.group.getObjectByName('player-airliner-smoke');

  // Clean cruise (gear retracted)
  rig.update(makeAirlinerState({ flaps: 0, flapsDeploy: 0, gearDeploy: 0, spoilers: 0, reverser: 0, fanPhase: 1.2 }), 0.016, false);
  assertNoNaNTransforms(rig.group, '787-cruise');
  assert.equal(rig.group.getObjectByName('airliner-nose-gear').visible, false);
  const cleanFlapZ = flapL.position.z;
  const cleanRevZ = revL.position.z;

  // Approach flaps 30 + gear down + aileron/elevator/rudder input
  rig.update(makeAirlinerState({ flaps: 30, flapsDeploy: 1, gearDown: true, gearDeploy: 1, aileron: 0.7, elevator: -0.5, rudder: 0.6, fanPhase: 2.4 }), 0.016, false);
  assertNoNaNTransforms(rig.group, '787-approach');
  assert.equal(rig.group.getObjectByName('airliner-nose-gear').visible, true);
  assert.ok(flapL.position.z > cleanFlapZ + 0.9, 'expected Fowler flaps slide aft');
  assert.ok(Math.abs(fanL.rotation.z - 2.4) < 1e-4, 'expected turbofan rotor spin');
  assert.ok(Math.abs(rud.rotation.y) > 0.15, 'expected rudder deflection');

  // Touchdown with spoilers + reverse thrust + smoke burst
  rig.update(makeAirlinerState({
    phase: 'rollout', gearDown: true, gearDeploy: 1, flaps: 30, flapsDeploy: 1,
    spoilers: 1, reverser: 1, justTouchedDown: true, gearSquat: 0.4, speed: 68, vz: -68,
  }), 0.016, false);
  assertNoNaNTransforms(rig.group, '787-touchdown');
  assert.ok(spL.rotation.x > 0.7, 'expected spoilers pop upward on touchdown');
  assert.ok(revL.position.z > cleanRevZ + 0.8, 'expected thrust reverser cowl slide aft');
  assert.equal(smoke.visible, true, 'expected touchdown tire smoke visible on justTouchedDown');

  rig.setVisible(false);
  rig.dispose();
});
