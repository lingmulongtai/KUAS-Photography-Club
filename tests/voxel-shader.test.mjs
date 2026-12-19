import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv } from '../src/scripts/hero/env.ts';
import {
  MAX_VOXEL_LIGHTS,
  VOXEL_SHADE_GLSL,
  VoxelLightRig,
  createVoxelMaterial,
} from '../src/scripts/hero/voxel/voxel-shader.ts';

test('VoxelLightRig selects up to 12 nearest lights within maxRange sorted by distance', () => {
  const rig = new VoxelLightRig();
  const lights = [];
  for (let i = 0; i < 20; i++) {
    lights.push({
      x: i * 15,
      y: 3,
      z: 0,
      radius: 6,
      color: [1.8, 0.45, 0.08],
      r0: 0.5,
    });
  }
  rig.setSource('test-lanterns', lights);
  assert.equal(rig.lightCount, 20);

  rig.updateForCamera(0, 3, 0, 280);
  assert.equal(rig.uniforms.uVLN.value, MAX_VOXEL_LIGHTS);
  assert.equal(rig.uniforms.uVLPos.value[0].x, 0);
  assert.equal(rig.uniforms.uVLPos.value[1].x, 15);
  assert.equal(rig.uniforms.uVLPos.value[11].x, 165);

  // Far away -> zero active lights
  rig.updateForCamera(5000, 3, 5000, 280);
  assert.equal(rig.uniforms.uVLN.value, 0);
});

test('createVoxelMaterial shares live VoxelLightRig uniform references and keeps sunShadow/fwidth uniform-flow', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const mat = createVoxelMaterial(env, rig, { toneAmp: 0.06, hueAmp: 0.025 });

  assert.strictEqual(mat.uniforms.uVLPos, rig.uniforms.uVLPos);
  assert.strictEqual(mat.uniforms.uVLCol, rig.uniforms.uVLCol);
  assert.strictEqual(mat.uniforms.uVLN, rig.uniforms.uVLN);
  assert.strictEqual(mat.uniforms.uSunDir, env.uSunDir);
  assert.ok(typeof mat.customProgramCacheKey === 'function');
  assert.match(mat.fragmentShader, /fwidth\(vVoxel\.xy\)/);
  assert.match(mat.fragmentShader, /sunShadow\(vWorld, n\)/);
  assert.match(VOXEL_SHADE_GLSL, /shadeVoxelSurface/);
  mat.dispose();
});
