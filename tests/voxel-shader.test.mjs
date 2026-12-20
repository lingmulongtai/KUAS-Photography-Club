import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnv } from '../src/scripts/hero/env.ts';
import {
  MAX_VOXEL_LIGHTS,
  VOXEL_LIGHT_CELL_SIZE,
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
  assert.strictEqual(mat.uniforms.uVLBounds, rig.uniforms.uVLBounds);
  assert.strictEqual(mat.uniforms.uSunDir, env.uSunDir);
  assert.ok(typeof mat.customProgramCacheKey === 'function');
  assert.match(mat.fragmentShader, /fwidth\(vVoxel\.xy\)/);
  assert.match(mat.fragmentShader, /sunShadow\(vWorld, n\)/);
  assert.match(VOXEL_SHADE_GLSL, /shadeVoxelSurface/);
  assert.match(VOXEL_SHADE_GLSL, /uniform vec4 uVLBounds;/);
  assert.match(VOXEL_SHADE_GLSL, /dot\([^)]+\)\s*<\s*uVLBounds\.w/);
  mat.dispose();
});

test('VoxelLightRig 128m spatial hash matches exact brute-force nearest-12 across 10K lights and populates uVLBounds', () => {
  assert.equal(VOXEL_LIGHT_CELL_SIZE, 128);
  const rig = new VoxelLightRig();
  const lights = [];
  // Deterministic pseudo-random scatter of 10,000 lights across a 6 km x 6 km Kyoto basin
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 10_000; i++) {
    lights.push({
      x: (rand() - 0.5) * 6000,
      y: 2 + rand() * 8,
      z: (rand() - 0.5) * 6000,
      radius: 4 + (i % 9),
      color: [1.5, 0.8, 0.3],
      r0: 0.6,
    });
  }
  rig.setSource('kyoto-10k', lights);

  const probes = [
    [0, 5, 0],
    [127.9, 4, 128.1],
    [-1420, 6, 890],
    [2990, 5, -2990],
  ];

  for (const [cx, cy, cz] of probes) {
    const maxRange = 280;
    const expected = lights
      .map((l) => ({
        l,
        d2: (l.x - cx) ** 2 + (l.y - cy) ** 2 + (l.z - cz) ** 2,
      }))
      .filter((e) => e.d2 <= maxRange * maxRange)
      .sort((a, b) => a.d2 - b.d2)
      .slice(0, MAX_VOXEL_LIGHTS);

    rig.updateForCamera(cx, cy, cz, maxRange, 1.0);
    assert.equal(rig.uniforms.uVLN.value, expected.length);

    let maxReach = 0;
    for (let i = 0; i < expected.length; i++) {
      const actualPos = rig.uniforms.uVLPos.value[i];
      const dActual = (actualPos.x - cx) ** 2 + (actualPos.y - cy) ** 2 + (actualPos.z - cz) ** 2;
      assert.ok(
        Math.abs(dActual - expected[i].d2) < 1e-6,
        `mismatch at rank ${i}: actual d2=${dActual} vs expected d2=${expected[i].d2}`,
      );
      maxReach = Math.max(maxReach, Math.sqrt(expected[i].d2) + Math.max(0.5, expected[i].l.radius));
    }

    const bounds = rig.uniforms.uVLBounds.value;
    assert.equal(bounds.x, cx);
    assert.equal(bounds.y, cy);
    assert.equal(bounds.z, cz);
    if (expected.length > 0) {
      assert.ok(bounds.w >= maxReach * maxReach, 'uVLBounds.w must enclose every active light radius');
      assert.ok(bounds.w < (maxReach + 1) ** 2, 'uVLBounds.w should stay tightly fitted around active lights');
    } else {
      assert.equal(bounds.w, 0);
    }
  }
});

test('VoxelLightRig skips work in O(1) during daylight (cityIntensity <= 0.01 or setCityActive(false))', () => {
  const rig = new VoxelLightRig();
  rig.setSource('day-test', [
    { x: 5, y: 3, z: 5, radius: 10, color: [1.8, 0.7, 0.2], r0: 0.8 },
  ]);

  // Daylight parameter -> immediate O(1) zero lights
  rig.updateForCamera(0, 3, 0, 280, 0.0);
  assert.equal(rig.uniforms.uVLN.value, 0);
  assert.equal(rig.uniforms.uVLBounds.value.w, 0);

  // Threshold boundary (<= 0.01) -> still skipped
  rig.updateForCamera(0, 3, 0, 280, 0.01);
  assert.equal(rig.uniforms.uVLN.value, 0);
  assert.equal(rig.uniforms.uVLBounds.value.w, 0);

  // Nighttime -> active
  rig.updateForCamera(0, 3, 0, 280, 0.5);
  assert.equal(rig.uniforms.uVLN.value, 1);
  assert.ok(rig.uniforms.uVLBounds.value.w > 0);

  // Global setCityActive(false) -> immediate O(1) skip when cityIntensity omitted
  rig.setCityActive(false);
  assert.equal(rig.uniforms.uVLN.value, 0);
  assert.equal(rig.uniforms.uVLBounds.value.w, 0);
  rig.updateForCamera(0, 3, 0, 280);
  assert.equal(rig.uniforms.uVLN.value, 0);

  // Re-enabling setCityActive(true) restores default active behavior
  rig.setCityActive(true);
  rig.updateForCamera(0, 3, 0, 280);
  assert.equal(rig.uniforms.uVLN.value, 1);
});
