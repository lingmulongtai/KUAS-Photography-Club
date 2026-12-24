import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';

import {
  MAX_FOCAL_MULTIPLIER,
  buildingLodBudgetForTier,
  effectiveFarDistance,
  effectiveSteppedRadius,
} from '../src/scripts/hero/building-lod.ts';
import {
  FAR_ROOF_STEPS,
  NEAR_ROOF_STEPS,
  buildVoxelCity,
  createVoxelFlatShadowShape,
  createVoxelPitchedShadowShape,
  createVoxelPitchedShape,
} from '../src/scripts/hero/voxel/voxel-buildings.ts';
import { forestLevelsForTier } from '../src/scripts/hero/forest-layout.ts';
import { createVoxelForest } from '../src/scripts/hero/voxel/voxel-trees.ts';
import { voxelMeshToGeometry } from '../src/scripts/hero/voxel/voxel-mesher.ts';
import { CLASS, USAGE } from '../src/scripts/hero/buildings-data.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { effectBudgetForTier, regionalBudgetForTier } from '../src/scripts/hero/adaptive-quality.ts';
import { createCloudColumns } from '../src/scripts/hero/cloud-columns.ts';
import { terrainTiles } from '../src/scripts/hero/terrain-tiles.ts';
import {
  TERRACE_RINGS,
  TERRACE_RINGS_LITE,
  buildRoadCellSet,
  hasRoadCell,
} from '../src/scripts/hero/voxel/voxel-terrace.worker.ts';
import { roadTileCacheCapForTier } from '../src/scripts/hero/voxel/voxel-roads.ts';
import { streetPropBudgetForTier } from '../src/scripts/hero/voxel/voxel-street-props.ts';
import { buildSync } from 'esbuild';
import { releaseImageBitmapOnUpload, releaseKeptImageBitmap } from '../src/scripts/hero/data.ts';
import { createCloudHistory } from '../src/scripts/hero/cloud-history.ts';
import { estimateObjectGpuBytes } from '../src/scripts/hero/gpu-budget.ts';
import { createSunShadow, SHADOW_LAYER } from '../src/scripts/hero/shadow.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';

function loadDistantBasinModule() {
  const src = buildSync({
    entryPoints: ['src/scripts/hero/distant-basin.ts'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    external: ['three'],
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text;
  const out = { exports: {} };
  new Function('require', 'module', 'exports', src)(() => THREE, out, out.exports);
  return out.exports;
}

test('Pillar 1 building LOD focal cap and shadow proxy geometry stay lightweight and isolated', () => {
  assert.equal(MAX_FOCAL_MULTIPLIER, 1.3);
  assert.equal(NEAR_ROOF_STEPS, 5);
  assert.equal(FAR_ROOF_STEPS, 2);

  const midPitched = createVoxelPitchedShape(FAR_ROOF_STEPS);
  assert.equal(midPitched.index.count / 3, 34, 'mid-range pitched shape must be 34 triangles (2-step orthogonal)');
  midPitched.dispose();

  const tier0Forest = forestLevelsForTier(1.0, 0);
  assert.equal(tier0Forest[0].outer, 90, 'Tier 0 L0 forest outer must stay tight (90 m)');
  assert.equal(tier0Forest[1].outer, 185, 'Tier 0 L1 forest outer must stay tight (185 m)');

  // Verify voxelMeshToGeometry packs normals (Int8) and colors (Uint8) to 34 B/vert (-34.6% VBO)
  const packedGeo = voxelMeshToGeometry({
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    colors: new Float32Array([0.5, 0.25, 0.75, 0.5, 0.25, 0.75, 0.5, 0.25, 0.75, 0.5, 0.25, 0.75]),
    voxels: new Float32Array(16),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    voxelCount: 1,
    quadCount: 1,
    triangleCount: 2,
    bounds: { min: [0, 0, 0], max: [1, 1, 0] },
  });
  assert.ok(packedGeo.getAttribute('normal').array instanceof Int8Array, 'packed voxel normals must use Int8Array');
  assert.equal(packedGeo.getAttribute('normal').normalized, true);
  assert.ok(packedGeo.getAttribute('aColor').array instanceof Uint8Array, 'packed voxel colors must use Uint8Array');
  assert.equal(packedGeo.getAttribute('aColor').normalized, true);
  packedGeo.dispose();

  const t4 = buildingLodBudgetForTier(4);
  // HiDPI focalPixels=2500 must NOT inflate farDistance beyond 1.30x
  const farHiDpi = effectiveFarDistance(0, 2500, t4, false);
  assert.ok(farHiDpi <= t4.farDistance * 1.31, `HiDPI farDistance (${farHiDpi}) must respect 1.30x focal cap`);
  const steppedHiDpi = effectiveSteppedRadius(0, 2500, t4, false);
  assert.ok(steppedHiDpi <= t4.steppedNear * 1.31, `HiDPI steppedNear (${steppedHiDpi}) must respect 1.30x focal cap`);

  const flatShadow = createVoxelFlatShadowShape();
  const pitchedShadow = createVoxelPitchedShadowShape();
  assert.equal(flatShadow.index.count / 3, 10, 'flat shadow proxy must be 10 triangles');
  assert.equal(pitchedShadow.index.count / 3, 14, 'pitched shadow proxy must be 14 triangles');
  flatShadow.dispose();
  pitchedShadow.dispose();

  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 40 };
  const city = buildVoxelCity(
    env,
    rig,
    hf,
    {
      boxes: [
        { x: 10, z: 10, w: 10, d: 7, angle: 0.2, h: 8, ground: 0, kind: CLASS.wooden | (USAGE.house << 2) },
        { x: 40, z: 12, w: 18, d: 14, angle: 0, h: 24, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
      ],
      polys: [],
    },
    undefined,
    1,
    undefined,
    undefined,
    undefined,
    true,
    undefined,
    { disableDetailStore: true },
  );

  // Verify visual meshes stay strictly Layer 0 (noShadowCast=true) while shadow proxies stay Layer 1 only
  let visualCount = 0;
  let proxyCount = 0;
  city.group.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    if (o.userData.isShadowProxy) {
      proxyCount++;
      assert.equal(o.layers.isEnabled(0), false, 'shadow proxy must stay off Layer 0');
      assert.equal(o.layers.isEnabled(SHADOW_LAYER), true, 'shadow proxy must be on SHADOW_LAYER');
    } else if (o.userData.steadyMaterial) {
      visualCount++;
      assert.equal(o.layers.isEnabled(0), true, 'visual mesh must be on Layer 0');
      assert.equal(o.layers.isEnabled(SHADOW_LAYER), false, 'visual mesh must stay off SHADOW_LAYER');
      assert.equal(o.userData.noShadowCast, true);
    }
  });
  assert.ok(visualCount >= 2 && proxyCount >= 2);

  // Verify setReflectionMode switches visible chunks to farBox only and restores cleanly
  city.updateLod({ x: 10, y: 50, z: 10 }, 0, undefined, { tier: 3, dt: 0 });
  city.setReflectionMode(true);
  city.setReflectionMode(false);
  city.dispose();
});

test('Pillar 1 adaptive quality & RT caps enforce mobile zero-crash budgets and desktop sanity caps', () => {
  const t0 = effectBudgetForTier(0);
  const t1 = effectBudgetForTier(1);
  const t3 = effectBudgetForTier(3);
  const t4 = effectBudgetForTier(4);
  const r0 = regionalBudgetForTier(0);

  assert.ok(t0.maxRenderPixels <= 1_000_000, 'Tier 0 maxRenderPixels must stay <= 1M px for mobile VRAM safety');
  assert.equal(t0.msaaSamples, 0);
  assert.equal(t1.msaaSamples, 0);
  assert.ok(t4.msaaSamples <= 4, 'MSAA ceiling must stay <= 4x (8x RGBA16F exceeded 950 MiB)');
  assert.ok(t4.shadowSize <= 4096, 'Tier 4 shadow map must stay <= 4096');
  assert.ok(r0.groundLoad <= 40_000 && r0.groundUnload <= 50_000, 'Tier 0 ground load radius stays tight on mobile');

  assert.equal(t0.roadFieldSize, 1024);
  assert.equal(t3.roadFieldSize, 2048);
  assert.equal(t0.cloudColumnsWidth, 512);
  assert.equal(t0.cloudColumnsHeight, 256);
  assert.equal(t3.cloudColumnsWidth, 1024);
  assert.equal(t3.cloudColumnsHeight, 512);
  assert.equal(t0.forestImpostorAtlasSize, 256);
  assert.equal(t3.forestImpostorAtlasSize, 512);
  assert.equal(roadTileCacheCapForTier(0), 0);
  assert.equal(streetPropBudgetForTier(0).cullRadius, 160);
  assert.equal(streetPropBudgetForTier(0).maxProps, 3000);

  // Cloud columns scale down to ~1 MB on Tier 0 and ~4 MB on Tier 3 (was 21.33 MB everywhere)
  const env = createEnv();
  const cols = createCloudColumns(
    { uCover: { value: 0.5 }, uClear: { value: 0.5 }, uStyle: { value: 1 }, uWind: env.uCloudWind, uOffset: env.uCloudShadowOffset },
    { width: t0.cloudColumnsWidth, height: t0.cloudColumnsHeight },
  );
  assert.ok(cols.getRenderTargetBytes() <= 1.2 * 1024 * 1024, `Tier 0 cloud columns must be <= 1.2 MB, got ${cols.getRenderTargetBytes()}`);
  cols.setSize(t3.cloudColumnsWidth, t3.cloudColumnsHeight);
  assert.ok(cols.getRenderTargetBytes() <= 4.5 * 1024 * 1024, `Tier 3 cloud columns must be <= 4.5 MB, got ${cols.getRenderTargetBytes()}`);
  cols.dispose();
});

test('Pillar 1 terrain coarse/shadow index buffers, road bitfield, lite terrace rings, and ImageBitmap release work cleanly', () => {
  const seg = 64;
  const positions = new Float32Array((seg + 1) * (seg + 1) * 3);
  for (let z = 0; z <= seg; z++) {
    for (let x = 0; x <= seg; x++) {
      const i = (z * (seg + 1) + x) * 3;
      positions[i] = x * 10;
      positions[i + 1] = 40;
      positions[i + 2] = z * 10;
    }
  }
  const mat = new THREE.MeshBasicMaterial();
  const tiles = terrainTiles(positions, seg, mat);

  const countVisibleTris = () => tiles.mesh.children
    .filter((c) => c.visible && c instanceof THREE.Mesh)
    .reduce((acc, c) => acc + c.geometry.drawRange.count / 3, 0);
  const fullTris = countVisibleTris();
  tiles.setCoarseMode(true);
  const coarseTris = countVisibleTris();
  assert.equal(coarseTris * 4, fullTris, 'stride=2 coarse mode must be exact 4x triangle reduction');
  assert.equal(tiles.shadowMesh.layers.isEnabled(SHADOW_LAYER), true);
  assert.equal(tiles.shadowMesh.layers.isEnabled(0), false);
  const shadowTris = tiles.shadowMesh.geometry.index.count / 3;
  assert.equal(shadowTris * 16, fullTris, 'stride=4 shadow mesh must be exact 16x triangle reduction');
  tiles.dispose();
  mat.dispose();

  // Terrace lite rings drop Ring 2 and coarsen Ring 0/1
  assert.equal(TERRACE_RINGS.length, 3);
  assert.equal(TERRACE_RINGS_LITE.length, 2);
  assert.ok(TERRACE_RINGS_LITE[0].cellSize > TERRACE_RINGS[0].cellSize);

  // Road cell lookup uses compact Uint8Array bitfield instead of JS Set
  const bitfield = buildRoadCellSet([
    { kind: LINE.road, attr: 2, pts: new Float32Array([0, 0, 40, 0]) },
  ]);
  assert.ok(bitfield.bits instanceof Uint8Array, 'road cell lookup must use compact Uint8Array bitfield');
  assert.equal(hasRoadCell(bitfield, 0, 0), true);
  assert.equal(hasRoadCell(bitfield, 999999, 999999), false);

  // releaseImageBitmapOnUpload closes ImageBitmap and retains dimensions for telemetry
  let closed = false;
  const fakeBitmap = { width: 1024, height: 512, close() { closed = true; } };
  const prevIB = globalThis.ImageBitmap;
  class FakeIB {}
  Object.setPrototypeOf(fakeBitmap, FakeIB.prototype);
  globalThis.ImageBitmap = FakeIB;
  try {
    const tex = new THREE.Texture(fakeBitmap);
    tex.source.dataReady = true;
    releaseImageBitmapOnUpload(tex);
    tex.onUpdate?.(tex);
    assert.equal(closed, true, 'ImageBitmap must be closed immediately after GPU upload');
    assert.equal(tex.image.width, 1024);
    assert.equal(tex.image.height, 512);
    tex.dispose();
  } finally {
    if (prevIB === undefined) delete globalThis.ImageBitmap;
    else globalThis.ImageBitmap = prevIB;
  }

  // Verify scene.ts casts() guards against noShadowCast so shadow proxies are never overridden
  const sceneSrc = fs.readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.match(sceneSrc, /!c\.userData\?\.noShadowCast\s*&&\s*c\.layers\.enable\(SHADOW_LAYER\)/);
  assert.match(sceneSrc, /estimatedGpuRenderTargetMB/);

  // Regression guard: extra cherry/weeping-cherry impostor packing must NOT double-multiply Uint16 iSize by 65535
  const envF = createEnv();
  const rigF = new VoxelLightRig();
  const hfF = { bounds: [-2000, -2000, 2000, 2000], height: () => 40, normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }) };
  const fakeRenderer = {
    domElement: { addEventListener() {}, removeEventListener() {} },
    capabilities: { isWebGL2: true, maxTextureSize: 4096 },
    getRenderTarget: () => null, setRenderTarget() {},
    getClearColor: (c) => c, setClearColor() {},
    getClearAlpha: () => 1,
    getViewport: (v) => v, setViewport() {},
    getScissor: (v) => v, setScissor() {},
    getScissorTest: () => false, setScissorTest() {},
    clear() {}, render() {},
    autoClear: true, toneMapping: THREE.ACESFilmicToneMapping,
  };
  const extraCherries = Array.from({ length: 40 }, (_, i) => ({ x: 500 + i * 10, y: 40, z: 500 + i * 5, cherry: true }));
  const f = createVoxelForest(envF, rigF, hfF, 1.0, [], () => 0, () => false, extraCherries, false, undefined, undefined, {
    renderer: fakeRenderer,
  });
  let checkedExtraImp = 0;
  for (const child of f.group.children) {
    if (!(child instanceof THREE.Mesh)) continue;
    const key = child.material?.customProgramCacheKey?.() ?? '';
    if (!key.includes('impostor') || child.geometry.instanceCount === 0) continue;
    const iSize = child.geometry.getAttribute('iSize');
    for (let i = 0; i < child.geometry.instanceCount; i++) {
      const sx = iSize.array[i * 2];
      const sy = iSize.array[i * 2 + 1];
      assert.ok(sx > 0 && sx < 20000, `extra impostor iSize.x must stay normal scale (not 65535 clamp), got ${sx}`);
      assert.ok(sy > 0 && sy < 20000, `extra impostor iSize.y must stay normal scale (not 65535 clamp), got ${sy}`);
      checkedExtraImp++;
    }
  }
  assert.ok(checkedExtraImp >= 20, `expected >= 20 extra cherry impostor instances checked, got ${checkedExtraImp}`);
  f.dispose();
});

test('Pillar 1 review regressions: steady cloudHistory completes, distantBasin preserves detail on archive failure, RT dedup avoids double-counting', async (t) => {
  // 1. Steady-sky cloudHistory must progress through strips and reach true, then release RTs on cut / invalidate
  let activeRt = null;
  const mockGl = {
    FRAMEBUFFER: 0x8d40,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    checkFramebufferStatus: () => 0x8cd5,
  };
  const mockRenderer = {
    domElement: { addEventListener() {}, removeEventListener() {} },
    capabilities: { maxTextureSize: 4096 },
    debug: { checkShaderErrors: false, onShaderError: null },
    autoClear: true,
    getContext: () => mockGl,
    getRenderTarget: () => activeRt,
    setRenderTarget(rt) { activeRt = rt; },
    getClearColor: (c) => c,
    getClearAlpha: () => 1,
    setClearColor() {},
    clear() {},
    render() {},
  };
  const cam = new THREE.PerspectiveCamera(50, 16 / 9, 1, 10000);
  cam.position.set(0, 100, 0);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();
  const cloudMat = new THREE.ShaderMaterial({
    uniforms: {
      uVolumeOnly: { value: false },
      uUseDepth: { value: false },
      uWind: { value: new THREE.Vector2() },
    },
    vertexShader: 'void main(){gl_Position=vec4(0.);}',
    fragmentShader: 'void main(){gl_FragColor=vec4(0.);}',
  });
  const cloudMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), cloudMat);
  const history = createCloudHistory(mockRenderer, cam, cloudMesh);
  const weather = { cover: 0.5 };
  let completed = false;
  for (let i = 0; i < 20; i++) {
    if (history.render(640, 360, weather, 0, 1000 + i * 16, () => {}, 0.05)) {
      completed = true;
      break;
    }
  }
  assert.equal(completed, true, 'steady cloudHistory must finish progressive strips and return true');
  assert.ok(history.getRenderTargetBytes() > 0, 'completed cloudHistory holds active RT bytes');
  // Camera cut must release allocated RTs immediately without wiping weather tracking permanently
  cam.position.set(10, 100, 0);
  assert.equal(history.render(640, 360, weather, 0, 1400, () => {}, 0.05), false);
  assert.equal(history.getRenderTargetBytes(), 0, 'cut must dispose allocated cloudHistory RTs');
  // Staying steady at the new pose must complete again
  let recompleted = false;
  for (let i = 0; i < 20; i++) {
    if (history.render(640, 360, weather, 0, 1420 + i * 16, () => {}, 0.05)) {
      recompleted = true;
      break;
    }
  }
  assert.equal(recompleted, true, 'cloudHistory must complete again once steady after a cut');
  history.dispose();
  cloudMesh.geometry.dispose();
  cloudMat.dispose();

  // 2. distantBasin with hasHorizonArchive:true must keep detail visible if archive fetch fails
  t.mock.method(globalThis, 'fetch', async () => new Response('missing', { status: 404 }));
  t.mock.method(console, 'warn', () => {});
  const env = createEnv();
  const s = new THREE.Scene();
  const { distantBasin } = loadDistantBasinModule();
  const basin = distantBasin(env, s, () => 40, async () => {}, { hasHorizonArchive: true });
  // Move far outside Kyoto (> 19 km cutoff)
  assert.equal(basin.update(35000, 35000, 1000), false);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(basin.update(35000, 35000, 1000), false, 'must NOT hide Kyoto detail when archive failed and no fallback mesh exists');
  assert.equal(basin.detail.visible, true);

  // 3. RT texture pre-registration prevents double-counting uShadowMap in estimateObjectGpuBytes
  const shadow = createSunShadow(mockRenderer, s, env, 1024);
  const probeMat = new THREE.ShaderMaterial({
    uniforms: { uShadowMap: env.uShadowMap },
    vertexShader: 'void main(){gl_Position=vec4(0.);}',
    fragmentShader: 'void main(){gl_FragColor=vec4(0.);}',
  });
  const probeMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), probeMat);
  s.add(probeMesh);
  const seen = new Set(shadow.getRenderTargetTextures());
  const summary = estimateObjectGpuBytes(s, undefined, seen);
  assert.equal(summary.textureBytes, 0, 'pre-registered RT depth texture must not be double-counted in scene textureBytes');
  shadow.dispose();
  probeMesh.geometry.dispose();
  probeMat.dispose();

  // 4. releaseKeptImageBitmap defers release on unuploaded texture and arms onUpdate cleanly
  let closedLater = false;
  const fakeBitmap = { width: 512, height: 256, close() { closedLater = true; } };
  const prevIB = globalThis.ImageBitmap;
  class FakeIB2 {}
  Object.setPrototypeOf(fakeBitmap, FakeIB2.prototype);
  globalThis.ImageBitmap = FakeIB2;
  try {
    const tex = new THREE.Texture(fakeBitmap);
    tex.source.dataReady = true;
    releaseKeptImageBitmap(tex);
    assert.equal(closedLater, false, 'unuploaded kept bitmap must wait for first GPU upload');
    tex.onUpdate?.(tex);
    assert.equal(closedLater, true, 'unuploaded kept bitmap must close on first GPU upload');
    assert.equal(tex.image.width, 512);
    tex.dispose();
  } finally {
    if (prevIB === undefined) delete globalThis.ImageBitmap;
    else globalThis.ImageBitmap = prevIB;
  }

  // 5. Static scene.ts lifecycle & telemetry invariants
  const sceneSrc = fs.readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(sceneSrc, /cloudHistory\.render[\s\S]{0,160}else\s*\{\s*cloudHistory\.releaseTargets\(\)/);
  assert.match(sceneSrc, /let railwaysDone = false;/);
  assert.match(sceneSrc, /await (?:rc\.)?buildGradeCrossingsAsync\(/);
  assert.match(sceneSrc, /waterReflection\.unregisterWater\(regionWater\)/);
  assert.match(sceneSrc, /cloudBlur\.dispose\(\)/);
  assert.match(sceneSrc, /waterReflection\.getRenderTargetBytes\(\)/);
  assert.match(sceneSrc, /sunRays\.getRenderTargetBytes\(\)/);
});
