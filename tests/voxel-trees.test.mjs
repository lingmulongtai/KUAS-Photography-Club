import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { SHADOW_LAYER } from '../src/scripts/hero/shadow.ts';
import { DEFAULT_VOXEL_AO_CURVE, meshVoxelGrid } from '../src/scripts/hero/voxel/voxel-mesher.ts';
import { VOXEL_PALETTE } from '../src/scripts/hero/voxel/voxel-palette.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  bambooShare,
  buildVoxelTreeTemplates,
  createVoxelForest,
  isBambooTree,
} from '../src/scripts/hero/voxel/voxel-trees.ts';

function hasColor(colors, target) {
  for (let i = 0; i < colors.length; i += 3) {
    if (
      Math.abs(colors[i] - target[0]) < 1e-3 &&
      Math.abs(colors[i + 1] - target[1]) < 1e-3 &&
      Math.abs(colors[i + 2] - target[2]) < 1e-3
    ) {
      return true;
    }
  }
  return false;
}

test('all voxel tree templates have strictly axis-aligned normals, outward CCW winding, AO in [0.38, 1.0], zero pyramids, and greedy savings', () => {
  const templates = buildVoxelTreeTemplates();
  const names = Object.keys(templates);
  assert.ok(names.length >= 19, `expected all near/mid/stand/far/horizon templates, got ${names.length}`);

  // Verify required hero voxel sizes
  assert.equal(templates.sakuraNear.voxelSize, 0.35);
  assert.equal(templates.sakuraWeepingNear.voxelSize, 0.35);
  assert.equal(templates.broadleafNear.voxelSize, 0.38);
  assert.equal(templates.cedarNear.voxelSize, 0.48);
  assert.equal(templates.bambooNear.voxelSize, 0.35);

  for (const tpl of Object.values(templates)) {
    const { raw, geometry, grid, palette, voxelSize, origin } = tpl;
    assert.ok(raw.triangleCount > 0, `${tpl.name} must emit triangles`);
    assert.ok(raw.voxelCount > 0, `${tpl.name} must contain voxels`);

    // 1. Strictly axis-aligned normals (|nx| + |ny| + |nz| === 1, no diagonal pyramid/cone faces)
    const nrm = raw.normals;
    for (let i = 0; i < nrm.length; i += 3) {
      const ax = Math.abs(nrm[i]);
      const ay = Math.abs(nrm[i + 1]);
      const az = Math.abs(nrm[i + 2]);
      assert.equal(ax + ay + az, 1, `${tpl.name} has non-axis-aligned normal (${nrm[i]}, ${nrm[i + 1]}, ${nrm[i + 2]})`);
      assert.ok(
        (ax === 1 && ay === 0 && az === 0) ||
          (ax === 0 && ay === 1 && az === 0) ||
          (ax === 0 && ay === 0 && az === 1),
        `${tpl.name} normal must be a cardinal unit vector`,
      );
    }

    // 2. Strictly outward CCW triangle winding
    const pos = raw.positions;
    const idx = raw.indices;
    for (let t = 0; t < idx.length; t += 3) {
      const i0 = idx[t] * 3;
      const i1 = idx[t + 1] * 3;
      const i2 = idx[t + 2] * 3;
      const e1x = pos[i1] - pos[i0], e1y = pos[i1 + 1] - pos[i0 + 1], e1z = pos[i1 + 2] - pos[i0 + 2];
      const e2x = pos[i2] - pos[i0], e2y = pos[i2 + 1] - pos[i0 + 1], e2z = pos[i2 + 2] - pos[i0 + 2];
      const cx = e1y * e2z - e1z * e2y;
      const cy = e1z * e2x - e1x * e2z;
      const cz = e1x * e2y - e1y * e2x;
      const dot = cx * nrm[i0] + cy * nrm[i0 + 1] + cz * nrm[i0 + 2];
      assert.ok(dot > 0, `${tpl.name} triangle ${t / 3} has inverted winding (dot=${dot})`);
    }

    // 3. Baked 4-neighbor vertex AO strictly in [0.38, 1.0]
    let minAo = Infinity;
    let maxAo = -Infinity;
    for (let i = 0; i < raw.voxels.length; i += 4) {
      const ao = raw.voxels[i + 2];
      assert.ok(ao >= DEFAULT_VOXEL_AO_CURVE[3] - 1e-5 && ao <= 1.0 + 1e-5, `${tpl.name} AO out of [0.38, 1.0]: ${ao}`);
      if (ao < minAo) minAo = ao;
      if (ao > maxAo) maxAo = ao;
    }
    assert.ok(Math.abs(maxAo - 1.0) < 1e-5, `${tpl.name} should have open AO=1.0 vertices, got ${maxAo}`);
    if (tpl.lod <= 1) {
      assert.ok(minAo <= DEFAULT_VOXEL_AO_CURVE[2] + 1e-5, `${tpl.name} near/mid template should have concave AO pockets, got minAo=${minAo}`);
    }

    // 4. Greedy meshing achieves genuine triangle savings compared to unmerged voxel faces
    const naive = meshVoxelGrid(grid, palette, {
      voxelSize,
      origin,
      aoCurve: DEFAULT_VOXEL_AO_CURVE,
      emitBottomAtZero: false,
      greedy: false,
    });
    assert.ok(
      raw.triangleCount < naive.triangleCount,
      `${tpl.name} greedy (${raw.triangleCount}) must beat naive (${naive.triangleCount})`,
    );

    // 5. Required BufferGeometry attributes exist for voxel shader, vertical occlusion & autumn cell lookup
    assert.ok(geometry.getAttribute('position'));
    assert.ok(geometry.getAttribute('normal'));
    assert.ok(geometry.getAttribute('aColor'));
    assert.ok(geometry.getAttribute('aVoxel'));
    assert.ok(geometry.getAttribute('aPart'));
    assert.ok(geometry.getAttribute('aCell'));
    const aLocalY = geometry.getAttribute('aLocalY');
    assert.ok(aLocalY, `${tpl.name} missing aLocalY attribute`);
    let maxLocalY = -Infinity;
    for (let i = 0; i < aLocalY.count; i++) {
      const ly = aLocalY.getX(i);
      assert.ok(ly >= -1e-5 && ly <= 1 + 1e-5, `${tpl.name} aLocalY out of [0, 1]: ${ly}`);
      if (ly > maxLocalY) maxLocalY = ly;
    }
    assert.ok(Math.abs(maxLocalY - 1.0) < 1e-4, `${tpl.name} aLocalY should reach 1.0 at apex, got ${maxLocalY}`);

    geometry.dispose();
  }
});

test('mid, stand, clump, far, and horizon templates are strictly centered, tapered on all 4 sides, multi-shade, and slope-footed', () => {
  const templates = buildVoxelTreeTemplates();

  const layerBounds = (grid, y) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let z = 0; z < grid.nz; z++) {
      for (let x = 0; x < grid.nx; x++) {
        if (grid.get(x, y, z) !== 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
        }
      }
    }
    return { minX, maxX, minZ, maxZ, spanX: maxX - minX + 1, spanZ: maxZ - minZ + 1 };
  };

  for (const tpl of Object.values(templates)) {
    if (tpl.lod < 1) continue;
    const { grid, raw, origin } = tpl;

    // 1. Accurately centered origin & X/Z footprint (no off-center grid shift)
    const cx = (raw.bounds.min[0] + raw.bounds.max[0]) * 0.5;
    const cz = (raw.bounds.min[2] + raw.bounds.max[2]) * 0.5;
    assert.ok(Math.abs(cx) < 1e-4, `${tpl.name} must be centered in X, got cx=${cx}`);
    assert.ok(Math.abs(cz) < 1e-4, `${tpl.name} must be centered in Z, got cz=${cz}`);

    // 2. Tapered inward on ALL 4 sides from widest canopy layer to crown apex (zero L-sofas, flat-Z loaves, or 2x2x2 cubes)
    let widest = { minX: 0, maxX: 0, minZ: 0, maxZ: 0, spanX: 0, spanZ: 0 };
    for (let y = 0; y < grid.ny; y++) {
      const b = layerBounds(grid, y);
      if (Number.isFinite(b.minX) && b.spanX * b.spanZ > widest.spanX * widest.spanZ) {
        widest = b;
      }
    }
    const apex = layerBounds(grid, grid.ny - 1);
    assert.ok(apex.spanX < widest.spanX && apex.spanZ < widest.spanZ, `${tpl.name} must taper in BOTH X and Z`);
    assert.ok(
      apex.minX > widest.minX && apex.maxX < widest.maxX && apex.minZ > widest.minZ && apex.maxZ < widest.maxZ,
      `${tpl.name} apex (${JSON.stringify(apex)}) must be strictly inset on all 4 sides of base (${JSON.stringify(widest)})`,
    );

    // 3. Downward slope footing skirt for all Stand / Clump / Far / Horizon templates (lod >= 2)
    if (tpl.lod >= 2) {
      assert.ok(origin[1] < 0, `${tpl.name} (lod ${tpl.lod}) must offset origin below y=0 for slope footing`);
      assert.ok(
        raw.bounds.min[1] <= -2.0,
        `${tpl.name} (lod ${tpl.lod}) must extend downward below y=0 into steep slopes, got minY=${raw.bounds.min[1]}`,
      );
    }
  }

  // 4. Multi-shade palette verification across mid / stand / clump / far / horizon
  for (const name of ['broadleafMid', 'broadleafStand', 'broadleafClump', 'broadleafFar']) {
    for (let s = 0; s < VOXEL_PALETTE.broadleaf.length; s++) {
      assert.ok(hasColor(templates[name].raw.colors, VOXEL_PALETTE.broadleaf[s]), `${name} missing broadleaf shade ${s}`);
    }
  }
  for (const name of ['cedarMid', 'cedarStand', 'cedarClump', 'cedarFar']) {
    for (let s = 0; s < VOXEL_PALETTE.cedar.length; s++) {
      assert.ok(hasColor(templates[name].raw.colors, VOXEL_PALETTE.cedar[s]), `${name} missing cedar shade ${s}`);
    }
  }
  for (const name of ['sakuraMid', 'sakuraStand']) {
    for (const idx of [1, 2, 4]) {
      assert.ok(hasColor(templates[name].raw.colors, VOXEL_PALETTE.sakura[idx]), `${name} missing sakura shade ${idx}`);
    }
  }
  for (const name of ['bambooMid', 'bambooStand']) {
    for (let s = 0; s < VOXEL_PALETTE.bamboo.length; s++) {
      assert.ok(hasColor(templates[name].raw.colors, VOXEL_PALETTE.bamboo[s]), `${name} missing bamboo shade ${s}`);
    }
  }
  for (const name of ['horizonNear', 'horizonFar']) {
    assert.ok(hasColor(templates[name].raw.colors, VOXEL_PALETTE.broadleaf[0]), `${name} missing dark base shade`);
    assert.ok(hasColor(templates[name].raw.colors, VOXEL_PALETTE.broadleaf[2]), `${name} missing sunlit crown cap shade`);
  }

  for (const tpl of Object.values(templates)) tpl.geometry.dispose();
});

test('hero templates include full MagicaVoxel species palettes, sakura fallen petals, and segmented bamboo', () => {
  const templates = buildVoxelTreeTemplates();

  // Both upright & weeping sakura use all 5 sakura pink shades + bark + fallen petal voxel blocks at y=0
  for (const sak of [templates.sakuraNear, templates.sakuraWeepingNear]) {
    for (let s = 0; s < VOXEL_PALETTE.sakura.length; s++) {
      assert.ok(hasColor(sak.raw.colors, VOXEL_PALETTE.sakura[s]), `${sak.name} missing sakura shade ${s}`);
    }
    assert.ok(hasColor(sak.raw.colors, VOXEL_PALETTE.sakuraBark), `${sak.name} missing sakuraBark`);
    assert.ok(hasColor(sak.raw.colors, VOXEL_PALETTE.sakuraPetal), `${sak.name} missing fallen sakuraPetal blocks`);

    const aPart = sak.geometry.getAttribute('aPart');
    const pos = sak.geometry.getAttribute('position');
    let petalVerts = 0;
    let barkVerts = 0;
    for (let i = 0; i < aPart.count; i++) {
      const p = aPart.getX(i);
      if (p === 2) {
        petalVerts++;
        assert.ok(pos.getY(i) <= sak.voxelSize + 1e-4, `${sak.name} fallen petals must sit at trunk base y=0`);
      } else if (p === 1) {
        barkVerts++;
      }
    }
    assert.ok(petalVerts >= 12 * 4, `${sak.name} should have scattered fallen petal blocks, got ${petalVerts} verts`);
    assert.ok(barkVerts > 20, `${sak.name} should have dark bark trunk & branches`);
  }

  // Broadleaf / Maple uses all 3 broadleaf greens + aged bark
  for (let s = 0; s < VOXEL_PALETTE.broadleaf.length; s++) {
    assert.ok(hasColor(templates.broadleafNear.raw.colors, VOXEL_PALETTE.broadleaf[s]), `broadleafNear missing shade ${s}`);
  }
  assert.ok(hasColor(templates.broadleafNear.raw.colors, VOXEL_PALETTE.woodAged), 'broadleafNear missing woodAged bark');

  // Kitayama Cedar uses all 3 cedar greens + cedar bark
  for (let s = 0; s < VOXEL_PALETTE.cedar.length; s++) {
    assert.ok(hasColor(templates.cedarNear.raw.colors, VOXEL_PALETTE.cedar[s]), `cedarNear missing shade ${s}`);
  }
  assert.ok(hasColor(templates.cedarNear.raw.colors, VOXEL_PALETTE.woodCedar), 'cedarNear missing woodCedar bark');

  // Bamboo uses all 3 bamboo greens + darker culm node rings
  for (let s = 0; s < VOXEL_PALETTE.bamboo.length; s++) {
    assert.ok(hasColor(templates.bambooNear.raw.colors, VOXEL_PALETTE.bamboo[s]), `bambooNear missing shade ${s}`);
  }
  assert.ok(hasColor(templates.bambooNear.raw.colors, VOXEL_PALETTE.cedar[1]), 'bambooNear missing segmented node rings');

  for (const tpl of Object.values(templates)) tpl.geometry.dispose();
});

test('createVoxelForest exposes full createForest API, uses strict 90-deg rotations, integrates VOXEL_SHADE_GLSL & VoxelLightRig, and stays within GPU tri budget', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const arashiyama = toLocal(35.0170, 135.6713);
  const maruyama = toLocal(35.0035, 135.7815);

  assert.ok(bambooShare(arashiyama.x, arashiyama.z) > 0.7, 'Arashiyama bamboo grove must have high bambooShare');

  const hf = {
    bounds: [-12000, -12000, 12000, 12000],
    height: (x, z) => 45 + Math.sin(x * 0.002) * 10 + Math.cos(z * 0.002) * 10,
    normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }),
  };

  let clearingActive = false;
  const excluded = (x, z) =>
    clearingActive && Math.abs(x - arashiyama.x) < 120 && Math.abs(z - arashiyama.z) < 120;

  let commitNotifies = 0;
  const forest = createVoxelForest(
    env,
    rig,
    hf,
    1.0,
    [],
    () => 0.85,
    excluded,
    [
      { x: maruyama.x, y: 55, z: maruyama.z, cherry: true },
      { x: maruyama.x + 12, y: 55, z: maruyama.z + 6, cherry: true },
      { x: maruyama.x + 24, y: 55, z: maruyama.z - 4, cherry: false },
    ],
    false,
    undefined,
    () => { commitNotifies++; },
  );

  // Verify exact createForest controller API surface
  for (const fn of [
    'plant',
    'plantAsync',
    'plantInitialAsync',
    'enableStreamFade',
    'addPhotoSampler',
    'updateCoverage',
    'follow',
    'cancelPlant',
    'contains',
    'refreshExclusions',
    'setShadowRegion',
    'setCacheLimit',
    'dispose',
  ]) {
    assert.equal(typeof forest[fn], 'function', `missing controller method ${fn}`);
  }
  assert.ok(forest.group instanceof THREE.Group);
  assert.equal(forest.count, 3, 'extra trees are built immediately');

  // Verify contains() respects coverage & exclusions
  assert.equal(forest.contains(arashiyama.x, arashiyama.z), true);
  clearingActive = true;
  assert.equal(forest.contains(arashiyama.x, arashiyama.z), false);
  clearingActive = false;

  // Test plantInitialAsync around Arashiyama bamboo grove
  await forest.plantInitialAsync(arashiyama, 0);
  await forest.plantAsync(arashiyama, 0);
  assert.ok(forest.count > 500, `expected planted forest trees, got ${forest.count}`);
  assert.ok(forest.cachedChunks > 0);
  assert.ok(forest.cachedBytes > 0);

  // Inspect materials, shader uniform control flow, cache keys, VoxelLightRig wiring, and strict 90-deg rotations
  const cacheKeys = new Set();
  const validRotBytes = new Set([0, 64, 128, 192]);
  let sawBambooMesh = false;
  let sawSakuraMesh = false;
  let sawCedarMesh = false;
  let sawBroadleafMesh = false;

  for (const obj of forest.group.children) {
    const mesh = obj;
    const mat = mesh.material;
    const key = mat.customProgramCacheKey();
    cacheKeys.add(key);

    if (key === 'voxel-trees-evergreen' && mat.uniforms.uTreeSway?.value >= 0.1) sawBambooMesh = true;
    if (key === 'voxel-trees-sakura') sawSakuraMesh = true;
    if (key === 'voxel-trees-evergreen' && mat.uniforms.uTreeSway?.value < 0.1) sawCedarMesh = true;
    if (key === 'voxel-trees-near' || key === 'voxel-trees-far') sawBroadleafMesh = true;

    // Shared VoxelLightRig & Env uniform object identity
    assert.strictEqual(mat.uniforms.uVLPos, rig.uniforms.uVLPos);
    assert.strictEqual(mat.uniforms.uVLCol, rig.uniforms.uVLCol);
    assert.strictEqual(mat.uniforms.uVLN, rig.uniforms.uVLN);
    assert.strictEqual(mat.uniforms.uSunDir, env.uSunDir);
    assert.strictEqual(mat.uniforms.uSpring, env.uSpring);
    assert.strictEqual(mat.uniforms.uAutumn, env.uAutumn);
    assert.strictEqual(mat.uniforms.uSnow, env.uSnow);

    // Uniform control flow & Early-Z: fwidth and sunShadow present, and ZERO steady-state discard!
    const frag = mat.fragmentShader;
    const idxFwidth = frag.indexOf('fwidth(vVoxel.xy)');
    const idxSunShadow = frag.indexOf('sunShadow(vWorld, n)');
    const idxDiscard = frag.indexOf('discard;');
    assert.ok(idxFwidth >= 0 && idxSunShadow >= 0, `${key} missing fwidth or sunShadow`);
    assert.ok(idxDiscard < 0 || (idxFwidth < idxDiscard && idxSunShadow < idxDiscard), `${key} discard before fwidth/sunShadow breaks uniform flow`);
    assert.equal(idxDiscard, -1, `${key} steady-state color shader must not contain discard;`);
    assert.match(frag, /shadeVoxelSurface/);

    // Strict 90-deg quantized rotation, quantized XZ aspect variation, uChunkMeta scale-in, & zero lean shear in vertex shader
    const vert = mat.vertexShader;
    assert.match(vert, /rot90XZ/);
    assert.match(vert, /aspectScaleXZ/);
    assert.match(vert, /uChunkMeta/);
    assert.doesNotMatch(vert, /\blean\b/);
    assert.doesNotMatch(vert, /cos\(a\)/);

    // Fragment polish: vertical canopy self-occlusion, backlit translucency, cohesive autumn (no binary per-voxel checkerboard)
    assert.match(frag, /smoothstep\(0\., \.95, vLocalY\)/);
    assert.match(frag, /dot\(-viewDir, uSunDir\)/);
    assert.doesNotMatch(frag, /step\(vh,\s*uAutumn/);
    if (key === 'voxel-trees-sakura') {
      assert.match(frag, /\(alb\.r - \.320\) \/ \.380/);
    }

    // Distance-calibrated seam strength: 0.95 near, 0.30 mid, 0.0 for level >= 2 stands/far/horizon
    const outerR = Math.round(Math.sqrt(mat.uniforms.uOuterSq.value));
    if (outerR === 135 || outerR > 1e6) {
      assert.equal(mat.uniforms.uVoxelSeamStrength.value, 0.95);
    } else if (outerR === 275) {
      assert.equal(mat.uniforms.uVoxelSeamStrength.value, 0.3);
    } else if (outerR >= 1480) {
      assert.equal(mat.uniforms.uVoxelSeamStrength.value, 0);
    }

    // Depth material also uses stable cache key, rot90XZ, and matching aspectScaleXZ
    const depthMat = mesh.userData.depthMaterial;
    assert.ok(depthMat);
    const dKey = depthMat.customProgramCacheKey();
    assert.ok(dKey === 'voxel-trees-depth' || dKey === 'voxel-trees-sakura-depth', `unexpected depth key: ${dKey}`);
    assert.match(depthMat.vertexShader, /rot90XZ/);
    assert.match(depthMat.vertexShader, /aspectScaleXZ/);

    // Every instance's iShape.x byte is strictly quantized to {0, 64, 128, 192} and iShape.z encodes aspect variation
    const iShape = mesh.geometry.getAttribute('iShape');
    const arr = iShape.data.array;
    const stride = iShape.data.stride;
    for (let i = 0; i < mesh.geometry.instanceCount; i++) {
      const rotByte = arr[i * stride + 4];
      assert.ok(validRotBytes.has(rotByte), `invalid unquantized rotation byte ${rotByte}`);
    }
  }

  assert.ok(sawBambooMesh, 'Arashiyama planting must include voxel-trees-bamboo meshes');
  assert.ok(sawSakuraMesh, 'planting must include voxel-trees-sakura meshes');
  assert.ok(sawCedarMesh, 'planting must include voxel-trees-cedar meshes');
  assert.ok(sawBroadleafMesh, 'planting must include broadleaf voxel meshes');
  assert.ok(forest.group.children.length <= 40, `pooled forest should compact draw calls, got ${forest.group.children.length} meshes`);

  // Verify shadow region updates SHADOW_LAYER cleanly
  forest.setShadowRegion(new THREE.Box3(
    new THREE.Vector3(arashiyama.x - 100, 0, arashiyama.z - 100),
    new THREE.Vector3(arashiyama.x + 100, 200, arashiyama.z + 100),
  ));
  let shadowEnabled = 0;
  let shadowDisabled = 0;
  for (const mesh of forest.group.children) {
    if (mesh.layers.isEnabled(SHADOW_LAYER)) shadowEnabled++;
    else shadowDisabled++;
  }
  assert.ok(shadowEnabled > 0 && shadowDisabled > 0, `expected localized shadow casters: enabled=${shadowEnabled}, disabled=${shadowDisabled}`);

  // Verify refreshExclusions removes excluded trees cleanly
  clearingActive = true;
  await forest.refreshExclusions([
    arashiyama.x - 120,
    arashiyama.z - 120,
    arashiyama.x + 120,
    arashiyama.z + 120,
  ]);
  for (const mesh of forest.group.children) {
    const iPos = mesh.geometry.getAttribute('iPos');
    for (let i = 0; i < mesh.geometry.instanceCount; i++) {
      assert.equal(excluded(iPos.getX(i), iPos.getZ(i)), false, 'excluded tree survived refreshExclusions');
    }
  }

  // Verify follow(), updateCoverage(), setCacheLimit(), cancelPlant()
  assert.equal(forest.follow({ x: arashiyama.x + 5, z: arashiyama.z + 5 }, 0), undefined);
  const moveWork = forest.follow({ x: maruyama.x, z: maruyama.z }, 90);
  if (moveWork) {
    forest.cancelPlant();
    await moveWork;
  }
  assert.equal(forest.pendingChunks, 0);

  await forest.updateCoverage(() => 0.4);
  forest.setCacheLimit(2 * 1024 * 1024);

  // Estimate visible triangles in a 65-degree forward frustum (<= 0.8M tris budget)
  const syncForest = createVoxelForest(env, rig, hf, 1.0, [], () => 0.75);
  syncForest.plant(arashiyama, 0);
  const cosHalfFov = Math.cos((35 * Math.PI) / 180);
  let visibleTris = 0;
  for (const mesh of syncForest.group.children) {
    if (!mesh.layers.isEnabled(0)) continue; // Count main color pass (Layer 0), not shadow-only Layer 1
    const geo = mesh.geometry;
    const trisPerInst = geo.index.count / 3;
    const iPos = geo.getAttribute('iPos');
    const u = mesh.material.uniforms;
    const innerSq = u.uInnerSq.value;
    const outerSq = u.uOuterSq.value;
    for (let i = 0; i < geo.instanceCount; i++) {
      const dx = iPos.getX(i) - arashiyama.x;
      const dz = iPos.getZ(i) - arashiyama.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < innerSq || d2 >= outerSq) continue;
      const d = Math.sqrt(d2);
      // Forward is -Z at bearing 0
      if (d < 40 || (-dz / d) >= cosHalfFov) {
        visibleTris += trisPerInst;
      }
    }
  }
  assert.ok(visibleTris <= 800_000, `visible triangles (${visibleTris}) exceeded 800k GPU budget`);
  syncForest.dispose();

  // Verify Level 2 Stand clusters shrink near forest edges (if (lv.level >= 2)) so stands don't spill onto roads/clearings
  const edgeX = arashiyama.x;
  const edgeForest = createVoxelForest(
    env,
    rig,
    hf,
    1.0,
    [],
    (x, _z) => (x < edgeX ? 0.85 : 0),
  );
  edgeForest.plant({ x: edgeX - 1050, z: arashiyama.z }, 90);
  let edgeMaxScale = 0;
  let interiorMaxScale = 0;
  for (const mesh of edgeForest.group.children) {
    const outerR = Math.round(Math.sqrt(mesh.material.uniforms.uOuterSq.value));
    if (outerR !== 1480 || mesh.material.customProgramCacheKey() !== 'voxel-trees-far') continue;
    const iPos = mesh.geometry.getAttribute('iPos');
    const iSize = mesh.geometry.getAttribute('iSize');
    for (let i = 0; i < mesh.geometry.instanceCount; i++) {
      const px = iPos.getX(i);
      const sXZ = iSize.getX(i);
      if (px > edgeX - 8 && px < edgeX) {
        if (sXZ > edgeMaxScale) edgeMaxScale = sXZ;
      } else if (px < edgeX - 80) {
        if (sXZ > interiorMaxScale) interiorMaxScale = sXZ;
      }
    }
  }
  assert.ok(
    edgeMaxScale > 0 && interiorMaxScale > edgeMaxScale * 1.25,
    `Level 2 Stand trees near forest edge (${edgeMaxScale.toFixed(4)}) must shrink compared to interior (${interiorMaxScale.toFixed(4)})`,
  );
  edgeForest.dispose();

  // Verify clean disposal
  forest.dispose();
  assert.equal(forest.count, 0);
  assert.equal(forest.cachedBytes, 0);
  assert.equal(forest.cachedChunks, 0);
  assert.equal(forest.group.children.length, 0);
  assert.ok(commitNotifies >= 0);
  assert.equal(typeof isBambooTree(arashiyama.x, arashiyama.z), 'boolean');
});
