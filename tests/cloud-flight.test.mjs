import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  applySubpixelProjectionOffset,
  assessCloudMotionFrame,
  cloudSubpixelStep,
  computeCloudTargetSizes,
  createCloudMotionBudget,
} from '../src/scripts/hero/cloud-flight.ts';
import { createCloudBlur } from '../src/scripts/hero/cloud-blur.ts';
import { WEATHER_SCALE } from '../src/scripts/hero/cloud-columns.ts';
import { collectWarmupEntries } from '../src/scripts/hero/shader-compile.ts';

test('2x2 Bayer and 2x1 sub-pixel projection offsets trace exact reconstruction pixel world rays', () => {
  const baseCam = new THREE.PerspectiveCamera(46, 1425 / 900, 4, 150000);
  baseCam.position.set(1250, 420, -980);
  baseCam.up.set(0.18, 0.98, -0.05).normalize(); // Banked bird chase camera
  baseCam.lookAt(-600, 680, -3400);
  baseCam.updateProjectionMatrix();
  baseCam.updateMatrixWorld();

  const marchCam = new THREE.PerspectiveCamera();
  marchCam.matrixAutoUpdate = false;
  marchCam.matrixWorld.copy(baseCam.matrixWorld);
  marchCam.matrixWorldInverse.copy(baseCam.matrixWorldInverse);

  for (const subsample of [4, 2, 1]) {
    const visited = new Set();
    for (let f = 0; f < subsample; f++) {
      const step = cloudSubpixelStep(subsample, f);
      visited.add(`${step.offsetX},${step.offsetY}`);
      const { reconW, reconH, marchW, marchH } = computeCloudTargetSizes(
        1425,
        900,
        0.5,
        1_000_000,
        step.strideX,
        step.strideY,
      );
      assert.equal(reconW, marchW * step.strideX);
      assert.equal(reconH, marchH * step.strideY);

      applySubpixelProjectionOffset(
        baseCam.projectionMatrix,
        marchCam.projectionMatrix,
        marchW,
        marchH,
        step.strideX,
        step.strideY,
        step.offsetX,
        step.offsetY,
      );
      marchCam.projectionMatrixInverse.copy(marchCam.projectionMatrix).invert();

      for (const [mx, my] of [
        [0, 0],
        [Math.floor(marchW / 3), Math.floor(marchH / 2)],
        [marchW - 1, marchH - 1],
      ]) {
        const rx = mx * step.strideX + step.offsetX;
        const ry = my * step.strideY + step.offsetY;
        const ndcMarchX = (2 * (mx + 0.5)) / marchW - 1;
        const ndcMarchY = (2 * (my + 0.5)) / marchH - 1;
        const ndcReconX = (2 * (rx + 0.5)) / reconW - 1;
        const ndcReconY = (2 * (ry + 0.5)) / reconH - 1;

        const rayMarch = new THREE.Vector3(ndcMarchX, ndcMarchY, 0.5)
          .unproject(marchCam)
          .sub(baseCam.position)
          .normalize();
        const rayRecon = new THREE.Vector3(ndcReconX, ndcReconY, 0.5)
          .unproject(baseCam)
          .sub(baseCam.position)
          .normalize();

        assert.ok(
          rayMarch.distanceTo(rayRecon) < 1e-6,
          `subsample=${subsample} phase=${f} pixel=(${mx},${my}) ray mismatch: ${rayMarch.distanceTo(rayRecon)}`,
        );
      }
    }
    assert.equal(visited.size, subsample, `subsample=${subsample} covers all sub-pixels in one cycle`);
  }
});

test('computeCloudTargetSizes keeps reconstruction dimensions invariant across subsample 1, 2, and 4', () => {
  const s1 = computeCloudTargetSizes(1425, 900, 0.625, 1_000_000, 1, 1);
  const s2 = computeCloudTargetSizes(1425, 900, 0.625, 1_000_000, 2, 1);
  const s4 = computeCloudTargetSizes(1425, 900, 0.625, 1_000_000, 2, 2);
  assert.equal(s1.reconW, s2.reconW);
  assert.equal(s1.reconW, s4.reconW);
  assert.equal(s1.reconH, s2.reconH);
  assert.equal(s1.reconH, s4.reconH);
  assert.equal(s4.marchW * 2, s4.reconW);
  assert.equal(s4.marchH * 2, s4.reconH);
  assert.equal(s2.marchW * 2, s2.reconW);
  assert.equal(s2.marchH, s2.reconH);
});

test('assessCloudMotionFrame tightens variance clamping during rapid bird banking and cuts on teleports/style flips', () => {
  const calm = assessCloudMotionFrame({
    turnRad: 0.001,
    moveDistM: 0.35,
    fovDeltaDeg: 0,
    slabProximityM: 900,
    sunDelta: 0.0001,
    stormFlashDelta: 0,
    styleDelta: 0,
  });
  assert.equal(calm.cut, false);
  assert.equal(calm.turnFactor, 0);

  // Full 58 deg/s bank at 30-60 fps (~0.025-0.038 rad/frame).
  const hardBank = assessCloudMotionFrame({
    turnRad: 0.036,
    moveDistM: 1.1,
    fovDeltaDeg: 0.35,
    slabProximityM: 300,
    sunDelta: 0.0002,
    stormFlashDelta: 0,
    styleDelta: 0,
  });
  assert.equal(hardBank.cut, false);
  assert.ok(hardBank.turnFactor > 0.75, `expected tight clamp on hard bank: ${hardBank.turnFactor}`);

  // Teleport cut
  assert.equal(
    assessCloudMotionFrame({
      turnRad: 0,
      moveDistM: 800,
      fovDeltaDeg: 0,
      slabProximityM: 800,
      sunDelta: 0,
      stormFlashDelta: 0,
      styleDelta: 0,
    }).cut,
    true,
  );

  // Cloud style flip cut (mid-weather transition)
  assert.equal(
    assessCloudMotionFrame({
      turnRad: 0,
      moveDistM: 0,
      fovDeltaDeg: 0,
      slabProximityM: 800,
      sunDelta: 0,
      stormFlashDelta: 0,
      styleDelta: 1,
    }).cut,
    true,
  );

  // Abrupt time-of-day jump cut
  assert.equal(
    assessCloudMotionFrame({
      turnRad: 0,
      moveDistM: 0,
      fovDeltaDeg: 0,
      slabProximityM: 800,
      sunDelta: 0.12,
      stormFlashDelta: 0,
      styleDelta: 0,
    }).cut,
    true,
  );
});

test('createCloudMotionBudget scales subsampling with GPU frame time and adaptive tier without oscillating', () => {
  const budget = createCloudMotionBudget();

  // Strong GPU at tier 4 with comfortable 5.5 ms GPU time stays at full 1x native quality.
  for (let i = 0; i < 30; i++) {
    assert.equal(
      budget.step({ tier: 4, inMotion: true, cloudCover: 0.58, gpuMs: 5.5, dt: 1 / 60, reconPixels: 900_000 }),
      1,
    );
  }

  // Heavy thick clouds pushing GPU time to 18 ms demote cleanly to 1/4 Bayer within ~0.35 s.
  let sub = 1;
  for (let i = 0; i < 30; i++) {
    sub = budget.step({ tier: 3, inMotion: true, cloudCover: 0.62, gpuMs: 18.0, dt: 1 / 60, reconPixels: 800_000 });
  }
  assert.equal(sub, 4);

  // Hovering right below the 12 ms threshold (e.g. 9.5 ms after saving cloud work) holds 4x without oscillating.
  for (let i = 0; i < 150; i++) {
    sub = budget.step({ tier: 3, inMotion: true, cloudCover: 0.62, gpuMs: 9.5, dt: 1 / 60, reconPixels: 800_000 });
  }
  assert.equal(sub, 4, 'deadband prevents oscillation when cloud savings drop GPU ms moderately');

  // Sustained big GPU headroom (4.5 ms for > 1.8 s) promotes step-by-step 4 -> 2 -> 1.
  for (let i = 0; i < 120; i++) {
    sub = budget.step({ tier: 3, inMotion: true, cloudCover: 0.30, gpuMs: 4.5, dt: 1 / 60, reconPixels: 800_000 });
  }
  assert.equal(sub, 2);
  for (let i = 0; i < 120; i++) {
    sub = budget.step({ tier: 3, inMotion: true, cloudCover: 0.30, gpuMs: 4.5, dt: 1 / 60, reconPixels: 800_000 });
  }
  assert.equal(sub, 1);

  // Safari / Apple GPU without EXT_disjoint_timer_query (gpuMs = null) scales to 1/4 in flight under thick clouds.
  budget.reset();
  for (let i = 0; i < 30; i++) {
    sub = budget.step({ tier: 3, inMotion: true, cloudCover: 0.55, gpuMs: null, dt: 1 / 48, reconPixels: 900_000 });
  }
  assert.equal(sub, 4);

  // Mobile tiers 0 and 1 immediately enter 1/4 subsampling on the first flight frame.
  budget.reset();
  assert.equal(
    budget.step({ tier: 1, inMotion: true, cloudCover: 0.45, gpuMs: null, dt: 1 / 60, reconPixels: 320_000 }),
    4,
  );
});

test('createCloudBlur executes quarter-grid raymarch + ping-pong temporal reprojection and advects wind in world metres', () => {
  const camera = new THREE.PerspectiveCamera(45, 1.6, 4, 150000);
  camera.position.set(0, 320, 0);
  camera.lookAt(0, 420, -1000);
  const uSubpixelScale = { value: new THREE.Vector2(1, 1) };
  const uSubpixelOffset = { value: new THREE.Vector2(0, 0) };
  const uTemporalJitter = { value: 0 };
  const uWind = { value: new THREE.Vector2(0.1, -0.05) };
  const uSunDir = { value: new THREE.Vector3(0.4, 0.8, 0.4).normalize() };
  const uDepthRes = { value: new THREE.Vector2(1280, 800) };
  const original = new THREE.ShaderMaterial({
    uniforms: {
      uVolumeOnly: { value: false },
      uBase: { value: 1000 },
      uTop: { value: 2200 },
      uStyle: { value: 2 },
      uWind,
      uSunDir,
      uDepthRes,
      uUseDepth: { value: true },
      uSceneDepth: { value: new THREE.Texture() },
      uSubpixelScale,
      uSubpixelOffset,
      uTemporalJitter,
    },
  });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), original);

  let activeTarget = null;
  let clearAlpha = 0.5;
  let fboChecks = 0;
  const clearColor = new THREE.Color(0.1, 0.2, 0.3);
  const passes = [];
  const gl = {
    FRAMEBUFFER: 1,
    FRAMEBUFFER_COMPLETE: 2,
    checkFramebufferStatus: () => {
      fboChecks++;
      return 2;
    },
  };
  const renderer = {
    debug: { onShaderError: null, checkShaderErrors: false },
    autoClear: true,
    getContext: () => gl,
    getRenderTarget: () => activeTarget,
    setRenderTarget: (t) => {
      activeTarget = t;
    },
    getClearColor: (c) => c.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: (c, a) => {
      clearColor.set(c);
      clearAlpha = a;
    },
    clear() {},
    compile() {},
    render(scene) {
      const mat = scene.children[0].material;
      passes.push({
        isMarch: mat === original,
        targetW: activeTarget.width,
        targetH: activeTarget.height,
        texture: activeTarget.texture,
        subScale: uSubpixelScale.value.toArray(),
        subOffset: uSubpixelOffset.value.toArray(),
        historyValid: mat.uniforms?.uHistoryValid?.value ?? null,
        windDelta: mat.uniforms?.uWindDeltaWorld?.value?.toArray?.() ?? null,
        turnFactor: mat.uniforms?.uTurnFactor?.value ?? null,
      });
    },
  };

  const blur = createCloudBlur(renderer, camera, mesh, 1);
  const compositeTextures = [];

  // Frame 0: quarter-grid march (400x250) + initial history reconstruction (800x500, historyValid=false).
  blur.render([0, 0], 1280, 800, 1, () => {
    compositeTextures.push(mesh.material.uniforms.uCloud.value);
    assert.deepEqual(mesh.material.uniforms.uCloudRes.value.toArray(), [800, 500]);
    assert.deepEqual(uDepthRes.value.toArray(), [1280, 800], 'restores full-res uDepthRes before composite');
  }, { subsample: 4 });

  assert.equal(passes.length, 2);
  assert.equal(passes[0].isMarch, true);
  assert.deepEqual([passes[0].targetW, passes[0].targetH], [400, 250]);
  assert.deepEqual(passes[0].subScale, [2, 2]);
  assert.deepEqual(passes[0].subOffset, [0, 0]);
  assert.equal(passes[1].isMarch, false);
  assert.deepEqual([passes[1].targetW, passes[1].targetH], [800, 500]);
  assert.equal(passes[1].historyValid, false);
  assert.equal(fboChecks, 1, 'verifies FBO completeness only once across march + recon targets');

  // Frame 1: camera banks & wind advances -> historyValid=true, ping-pongs to second history target, diagonal Bayer (1,1).
  camera.position.x += 1.4;
  camera.rotateY(0.032);
  uWind.value.x += 0.0022;
  blur.render([0, 0], 1280, 800, 1, () => {
    compositeTextures.push(mesh.material.uniforms.uCloud.value);
  }, { subsample: 4 });

  assert.equal(passes.length, 4);
  assert.deepEqual(passes[2].subOffset, [1, 1], 'frame 1 visits diagonal Bayer sub-pixel (1, 1)');
  assert.equal(passes[3].historyValid, true);
  assert.notEqual(compositeTextures[0], compositeTextures[1], 'ping-pongs between two history textures');
  assert.ok(Math.abs(passes[3].windDelta[0] - 0.0022 / WEATHER_SCALE) < 1e-4);
  assert.ok(passes[3].turnFactor > 0.5, 'banking turn raises turnFactor to tighten neighbourhood clamping');
  assert.equal(fboChecks, 1, 'no extra FBO completeness flushes on subsequent frames');

  // Restores original material & uniform defaults after composite.
  assert.equal(mesh.material, original);
  assert.deepEqual(uSubpixelScale.value.toArray(), [1, 1]);
  assert.deepEqual(uSubpixelOffset.value.toArray(), [0, 0]);
  assert.equal(uTemporalJitter.value, 0);
  blur.dispose();
});

test('cloudBlur exposes reconMesh and compositeMesh with valid depth fallback for no-KHR shader warmup', () => {
  const camera = new THREE.PerspectiveCamera(45, 1.6, 4, 150000);
  const original = new THREE.ShaderMaterial({ uniforms: { uVolumeOnly: { value: false } } });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), original);
  const gl = { FRAMEBUFFER: 1, FRAMEBUFFER_COMPLETE: 2, checkFramebufferStatus: () => 2 };
  const renderer = {
    debug: { onShaderError: null },
    getContext: () => gl,
    getRenderTarget: () => null,
    setRenderTarget() {},
    getClearColor() {},
    getClearAlpha: () => 1,
    setClearColor() {},
    clear() {},
    render() {},
  };
  const blur = createCloudBlur(renderer, camera, mesh, 1);
  const entries = [
    ...collectWarmupEntries(blur.compositeMesh),
    ...collectWarmupEntries(blur.reconMesh),
  ];
  assert.equal(entries.length, 2, 'both compositeMesh and reconMesh are collected by no-KHR warmup');
  assert.ok(blur.reconMesh.material.uniforms.uSceneDepth.value instanceof THREE.Texture);
  assert.ok(blur.reconMesh.material.uniforms.uMarchTex.value instanceof THREE.Texture);
  assert.ok(blur.reconMesh.material.uniforms.uHistoryTex.value instanceof THREE.Texture);
  blur.dispose();
});
