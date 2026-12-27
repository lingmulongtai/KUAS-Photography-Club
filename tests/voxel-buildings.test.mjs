import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { CLASS, USAGE } from '../src/scripts/hero/buildings-data.ts';
import { PART } from '../src/scripts/hero/building-details.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';
import { SHADOW_LAYER } from '../src/scripts/hero/shadow.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  ANGLE_QUANT_RAD,
  FAR_ROOF_STEPS,
  NEAR_ROOF_STEPS,
  VOXEL_BUILDING_FS,
  VOXEL_BUILDING_STEADY_FS,
  VOXEL_DEPTH_FS,
  buildVoxelCity,
  buildVoxelCityAsync,
  buildVoxelResidentCity,
  createVoxelFarBoxShape,
  createVoxelFlatShape,
  createVoxelPitchedShape,
  quantizeBuildingAngle,
  voxelRoofFor,
} from '../src/scripts/hero/voxel/voxel-buildings.ts';
import {
  STREET_PROP_CULL_DISTANCE,
  STREET_PROP_KINDS,
  buildVoxelStreetPropTemplates,
  buildVoxelStreetProps,
} from '../src/scripts/hero/voxel/voxel-street-props.ts';

function assertStrictlyOrthogonalGeometry(geo, label) {
  const pos = geo.getAttribute('position');
  const nrm = geo.getAttribute('normal');
  const idx = geo.getIndex();
  assert.ok(pos && pos.count > 0, `${label}: expected non-empty position attribute`);
  assert.ok(nrm && nrm.count === pos.count, `${label}: normal count must match position count`);
  assert.ok(idx && idx.count > 0 && idx.count % 3 === 0, `${label}: expected valid triangle index buffer`);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), `${label}: non-finite vertex at ${i}`);

    const nx = nrm.getX(i), ny = nrm.getY(i), nz = nrm.getZ(i);
    const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
    const sum = ax + ay + az;
    const maxAxis = Math.max(ax, ay, az);
    assert.ok(
      Math.abs(sum - 1) < 1e-5 && Math.abs(maxAxis - 1) < 1e-5,
      `${label}: non-orthogonal normal (${nx}, ${ny}, ${nz}) at vertex ${i}`,
    );
  }

  // Verify every triangle is wound CCW outward along its orthogonal normal
  for (let t = 0; t < idx.count; t += 3) {
    const i0 = idx.getX(t), i1 = idx.getX(t + 1), i2 = idx.getX(t + 2);
    const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
    const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
    const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const fx = e1y * e2z - e1z * e2y;
    const fy = e1z * e2x - e1x * e2z;
    const fz = e1x * e2y - e1y * e2x;
    const dot = fx * nrm.getX(i0) + fy * nrm.getY(i0) + fz * nrm.getZ(i0);
    assert.ok(dot >= -1e-6, `${label}: inverted triangle winding at tri ${t / 3} (dot=${dot})`);
  }
}

test('all voxel building unit shapes have strictly orthogonal normals (zero sloped faces) and finite positions', () => {
  const flat = createVoxelFlatShape();
  const near7 = createVoxelPitchedShape(NEAR_ROOF_STEPS);
  const far3 = createVoxelPitchedShape(FAR_ROOF_STEPS);
  const farBox = createVoxelFarBoxShape();

  assertStrictlyOrthogonalGeometry(flat, 'flatShape');
  assertStrictlyOrthogonalGeometry(near7, 'pitched7Shape');
  assertStrictlyOrthogonalGeometry(far3, 'pitched3Shape');
  assertStrictlyOrthogonalGeometry(farBox, 'farBoxShape');

  // Verify 7-step roof has strictly more triangles than 3-step far roof, and includes ridge cap (role=4) & eaves soffit/bargeboard (role=5)
  assert.ok(near7.getIndex().count > far3.getIndex().count, '7-step roof should have more tris than 3-step roof');
  const nearRoles = new Set(Array.from(near7.getAttribute('aRole').array));
  assert.ok(nearRoles.has(0) && nearRoles.has(1) && nearRoles.has(2) && nearRoles.has(4) && nearRoles.has(5));
  const nearParts = new Set(Array.from(near7.getAttribute('aPart').array));
  assert.ok(nearParts.has(1) && nearParts.has(2) && nearParts.has(3) && nearParts.has(4), 'pitched shape should include ±Z soffit, ridge cap, gable bargeboard, and ±X hip soffit');

  // Verify flat shape includes recessed terrace (role=3), parapet/penthouse (role=6), and AC units (role=7)
  const flatRoles = new Set(Array.from(flat.getAttribute('aRole').array));
  assert.ok(flatRoles.has(0) && flatRoles.has(3) && flatRoles.has(6) && flatRoles.has(7));

  flat.dispose();
  near7.dispose();
  far3.dispose();
  farBox.dispose();
});

test('Option B angle quantization snaps cleanly to 0.5 degree increments and Kyoto 5-sun roof pitch', () => {
  const a = quantizeBuildingAngle(0.371234);
  const steps = a / ANGLE_QUANT_RAD;
  assert.ok(Math.abs(steps - Math.round(steps)) < 1e-9, `expected exact 0.5 deg multiple, got ${steps}`);
  assert.ok(Math.abs(a - 0.371234) <= ANGLE_QUANT_RAD * 0.5 + 1e-12);

  const machiya = { x: 0, z: 0, w: 12, d: 8, angle: 0.4, h: 7.5, ground: 0, kind: CLASS.wooden | (USAGE.house << 2) };
  const roof = voxelRoofFor(machiya);
  assert.equal(roof.type, 1);
  // 0.25 * d over 0.5 * d half-width => 26.565 deg 5-sun Kyoto pitch
  assert.equal(roof.rh, 2.0);
});

test('voxelRoofFor produces authentic hipped/gabled roof variety for near-square wooden & low-rise sturdy houses', () => {
  // Rectangular wooden houses (w/d >= 1.38, e.g. 12x8) stay gabled
  for (let i = 0; i < 60; i++) {
    const r = voxelRoofFor({
      x: -4000 + i * 113,
      z: -2000 + i * 71,
      w: 12,
      d: 8,
      angle: 0,
      h: 7.5,
      ground: 0,
      kind: CLASS.wooden | (USAGE.house << 2),
    });
    assert.equal(r.type, 1);
    assert.equal(r.rh, 2.0);
  }

  // Near-square wooden houses (w/d < 1.38, area <= 260) produce ~38% hipped (type 2) and ~62% gabled (type 1)
  let woodHip = 0;
  let woodGable = 0;
  const N = 200;
  for (let i = 0; i < N; i++) {
    const r = voxelRoofFor({
      x: -3500 + (i % 20) * 43,
      z: -1200 + Math.floor(i / 20) * 57,
      w: 9,
      d: 8,
      angle: 0,
      h: 7.5,
      ground: 0,
      kind: CLASS.wooden | (USAGE.house << 2),
    });
    assert.ok(r.type === 1 || r.type === 2, `expected pitched roof, got type ${r.type}`);
    assert.ok(r.rh >= 1.4 && r.rh <= 3.5);
    if (r.type === 2) woodHip++;
    else woodGable++;
  }
  assert.ok(woodHip >= N * 0.25 && woodHip <= N * 0.52, `expected ~38% wooden hip roofs, got ${woodHip}/${N}`);
  assert.ok(woodGable >= N * 0.48 && woodGable <= N * 0.75, `expected ~62% wooden gable roofs, got ${woodGable}/${N}`);

  // Low-rise sturdy detached houses (h <= 10, area <= 180) get hipped/gabled/flat variety (~38% hipped)
  let sturdyHip = 0;
  let sturdyGable = 0;
  let sturdyFlat = 0;
  for (let i = 0; i < N; i++) {
    const r = voxelRoofFor({
      x: -4200 + (i % 20) * 47,
      z: 300 + Math.floor(i / 20) * 61,
      w: 9,
      d: 8,
      angle: 0,
      h: 7.5,
      ground: 0,
      kind: CLASS.sturdy | (USAGE.house << 2),
    });
    if (r.type === 2) sturdyHip++;
    else if (r.type === 1) sturdyGable++;
    else sturdyFlat++;
  }
  assert.ok(sturdyHip >= N * 0.25 && sturdyHip <= N * 0.52, `expected ~38% sturdy house hip roofs, got ${sturdyHip}/${N}`);
  assert.ok(sturdyGable > 0 && sturdyFlat > 0, `expected gabled and modern flat sturdy houses too (g=${sturdyGable}, f=${sturdyFlat})`);

  // Tall sturdy houses, sturdy offices, and sheds remain flat
  assert.equal(voxelRoofFor({ x: 10, z: 10, w: 9, d: 8, angle: 0, h: 14, ground: 0, kind: CLASS.sturdy | (USAGE.house << 2) }).type, 0);
  assert.equal(voxelRoofFor({ x: 10, z: 10, w: 9, d: 8, angle: 0, h: 8, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) }).type, 0);
  assert.equal(voxelRoofFor({ x: 10, z: 10, w: 6, d: 5, angle: 0, h: 4, ground: 0, kind: CLASS.shed | (USAGE.unknown << 2) }).type, 0);
});

test('voxel building shaders keep gable walls clean, fix alley-AO & wooden poly roofs, and keep USAGE.house non-commercial', () => {
  // 1. Gable fascia trim is computed per-fragment from interpolated vAux (not solid-brown vertex gableRim)
  assert.match(VOXEL_BUILDING_FS, /float edgeDist = max\(0\., vAux\.w - abs\(vAux\.x\)\);/);
  assert.match(VOXEL_BUILDING_FS, /float gableRim = /);

  // 2. Alley-AO uses actual height above ground (vAux.z), never vWall.y
  assert.match(VOXEL_BUILDING_FS, /builtAt\(vWorld\.xz, 30\.\)\) \* \(1\. - smoothstep\(1\., 11\., vAux\.z\)\)/);
  assert.doesNotMatch(VOXEL_BUILDING_FS, /builtAt\(vWorld\.xz, 30\.\)\) \* \(1\. - smoothstep\(1\., 11\., vWall\.y\)\)/);

  // 3. Wooden PolyBuilding roofs (role == 3) get kawara/slate shading instead of grey concrete terrace
  assert.match(VOXEL_BUILDING_FS, /else if \(role > 2\.5 && role < 3\.5\) \{\s*\/\/[^\n]*\n\s*if \(wooden\)/);

  // 4. Zero European Tudor half-timbering on wooden walls
  assert.doesNotMatch(VOXEL_BUILDING_FS, /if \(bx < \.5\) albedo = C_WOOD_AGED/);
  assert.doesNotMatch(VOXEL_BUILDING_FS, /albedo = wooden \? C_WOOD_AGED/);

  // 5. Japanese detached house & Kyomachiya features + directional fw anti-aliasing + strict non-commercial house/apartment rule
  assert.match(VOXEL_BUILDING_FS, /C_FOUNDATION/);
  assert.match(VOXEL_BUILDING_FS, /C_SIDING_IVORY/);
  assert.match(VOXEL_BUILDING_FS, /C_SLATE_ROOF/);
  assert.match(VOXEL_BUILDING_FS, /C_ROOF_UMBER/);
  assert.match(VOXEL_BUILDING_FS, /vec2 fwWall = fwidth\(vWall\);/);
  assert.match(VOXEL_BUILDING_FS, /bool commercialFront = !isHouseUse && abs\(use - 2\.\) > \.5/);
  assert.match(VOXEL_BUILDING_FS, /if \(isShed\)/);

  // 6. Inspect compiled vertex shaders & verify flat-roof detail deduplication and house exclusion
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 40 };
  const city = buildVoxelCity(env, rig, hf, {
    boxes: [
      // Modern flat sturdy detached house (explicit roof type 0): must NOT get apartment balconies or rooftop clutter
      { x: 12, z: 12, w: 9, d: 8, angle: 0, h: 7.5, ground: 0, kind: CLASS.sturdy | (USAGE.house << 2), roof: { type: 0, rh: 0 } },
      // Tall commercial flat building: keeps facade frame/tank details, drops duplicate parapet/penthouse/low-AC/duct
      { x: 40, z: 12, w: 20, d: 16, angle: 0, h: 24, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
    ],
    polys: [],
  });

  // Verify vertex shaders: flush gable wall at ±w/2, full ridge extension w*0.5 + ohX, poly roof height aboveGround
  const instVs = city.materials[0].vertexShader;
  const polyVs = city.materials[4].vertexShader;
  assert.match(instVs, /xz\.x = sign\(p\.x\) \* \(w \* \.5\);/);
  assert.match(instVs, /float halfRidgeX = mix\(w \* \.5 \+ ohX, hipRidgeX, hip\);/);
  assert.match(instVs, /float allowRoofEquip = step\(9\.0, h\) \* \(isHouseOrShed \? 0\. : 1\.\);/);
  assert.match(polyVs, /float aboveGround = abs\(normal\.y\) > \.5 \? aInfo\.z : aWall\.y;/);

  // Trigger detail tile generation right beside both buildings
  city.updateLod({ x: 25, y: 55, z: 12 }, 0, undefined, { tier: 4, dt: 0 });
  const detailMat = city.materials[5];
  let detailInstances = 0;
  let rooftopAcUnits = 0;
  let rooftopDucts = 0;
  city.group.traverse(obj => {
    if (!(obj instanceof THREE.Mesh) || obj.material !== detailMat) return;
    const iMeta = obj.geometry.getAttribute('iMeta');
    const iSize = obj.geometry.getAttribute('iSize');
    const iCenter = obj.geometry.getAttribute('iCenter');
    const iBase = obj.geometry.getAttribute('iBase');
    const count = obj.geometry.instanceCount;
    for (let i = 0; i < count; i++) {
      detailInstances++;
      const kind = Math.round(iMeta.getX(i));
      const part = Math.round(iMeta.getZ(i));
      const h = iMeta.getW(i);
      const sx = iSize.getX(i);
      const sy = iSize.getY(i);
      const sz = iSize.getZ(i);
      const cy = iCenter.getY(i);
      const base = iBase.getX(i);
      // Low-rise USAGE.house must produce zero boxDetails instances
      assert.notEqual(kind >> 2, USAGE.house, 'low-rise USAGE.house should not receive boxDetails');
      // Thin perimeter parapet strips stay deduplicated against createVoxelFlatShape's shader parapet
      assert.ok(!(part === PART.structure && Math.min(sx, sz) < 0.35), 'duplicate thin parapet PART.structure should be stripped');
      // Outdoor AC unit rows & refrigerant piping ducts are restored and lifted cleanly onto the +0.50 m parapet deck
      if (part === PART.unit && sy < 1.2) {
        rooftopAcUnits++;
        assert.ok(cy - sy * 0.5 >= base + h + 0.49, 'rooftop AC unit sits cleanly on top of +0.50 m parapet deck');
      }
      if (part === PART.duct) {
        rooftopDucts++;
        assert.ok(cy - sy * 0.5 >= base + h + 0.49, 'rooftop duct sits cleanly on top of +0.50 m parapet deck');
      }
    }
  });
  assert.ok(detailInstances > 0, 'expected non-redundant facade/rooftop details on tall office building');
  assert.ok(rooftopAcUnits > 0, 'expected restored outdoor AC unit rows on tall office building');
  assert.ok(rooftopDucts > 0, 'expected restored rooftop refrigerant ducts on tall office building');
  city.dispose();
});

test('buildVoxelCity, buildVoxelCityAsync, and buildVoxelResidentCity match exact contracts and share VoxelLightRig uniforms', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 42 };
  const data = {
    boxes: [
      // Kyoto machiya (wooden pitched)
      { x: 10, z: 10, w: 10, d: 7, angle: 0.25, h: 7.5, ground: 0, kind: CLASS.wooden | (USAGE.house << 2) },
      // Large wooden hall (hipped)
      { x: 40, z: 12, w: 24, d: 14, angle: 0.0, h: 12, ground: 0, kind: CLASS.wooden | (USAGE.public << 2) },
      // Modern commercial building (flat terrace + parapet + penthouse)
      { x: -20, z: 18, w: 18, d: 14, angle: 0.78, h: 24, ground: 0, kind: CLASS.sturdy | (USAGE.shop << 2) },
      // Tall office tower (aviation beacon eligible)
      { x: 60, z: -30, w: 22, d: 18, angle: 0.1, h: 78, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
    ],
    polys: [
      {
        ring: new Float32Array([80, 0, 96, 0, 96, 14, 88, 14, 88, 8, 80, 8]),
        h: 18,
        ground: 0,
        kind: CLASS.sturdy | (USAGE.office << 2),
      },
    ],
  };

  // Uniform control flow verification: fwidth and sunShadow must appear BEFORE the first discard in VOXEL_BUILDING_FS
  const fwIdx = VOXEL_BUILDING_FS.indexOf('fwidth(');
  const shIdx = VOXEL_BUILDING_FS.indexOf('sunShadow(');
  const discIdx = VOXEL_BUILDING_FS.indexOf('discard;');
  assert.ok(fwIdx > 0 && shIdx > 0 && discIdx > 0);
  assert.ok(fwIdx < discIdx && shIdx < discIdx, 'fwidth and sunShadow must run before any discard');
  assert.match(VOXEL_BUILDING_FS, /shadeVoxelSurface\(/);

  const city = buildVoxelCity(env, rig, hf, data);
  assert.ok(city.group instanceof THREE.Group);
  assert.ok(city.fallback instanceof THREE.Group);
  assert.equal(city.overview, null);
  assert.ok(Array.isArray(city.materials) && city.materials.length >= 5);
  assert.equal(typeof city.updateLod, 'function');
  assert.equal(typeof city.dispose, 'function');

  for (const mat of city.materials) {
    assert.strictEqual(mat.uniforms.uVLPos, rig.uniforms.uVLPos);
    assert.strictEqual(mat.uniforms.uVLCol, rig.uniforms.uVLCol);
    assert.strictEqual(mat.uniforms.uVLN, rig.uniforms.uVLN);
    assert.ok(typeof mat.customProgramCacheKey === 'function');
    assert.ok(mat.customProgramCacheKey().startsWith('voxel-building-'));
  }

  let shadowEnabledMeshes = 0;
  city.group.traverse(o => {
    if (o instanceof THREE.Mesh && o.userData.depthMaterial) {
      assert.ok(o.layers.isEnabled(SHADOW_LAYER), 'building chunk mesh should enable SHADOW_LAYER');
      shadowEnabledMeshes++;
    }
  });
  assert.ok(shadowEnabledMeshes >= 4, `expected >=4 shadow-casting chunk meshes, got ${shadowEnabledMeshes}`);

  // Exercise LOD transitions (near -> mid -> far)
  city.updateLod({ x: 10, y: 50, z: 10 }, 0, undefined, { tier: 4, dt: 0 });
  city.updateLod({ x: 10, y: 50, z: 10000 }, 0, undefined, { tier: 2, dt: 0 });
  city.dispose();

  const asyncCity = await buildVoxelCityAsync(env, rig, hf, data, () => true, 1, () => true);
  assert.ok(asyncCity && asyncCity.group instanceof THREE.Group);
  asyncCity.dispose();

  const resident = await buildVoxelResidentCity(env, rig, hf, data);
  assert.ok(resident.mesh instanceof THREE.Group);
  assert.ok(resident.lodMesh instanceof THREE.Group);
  assert.equal(typeof resident.setDetailBox, 'function');
  assert.equal(typeof resident.updateLod, 'function');
  resident.updateLod({ x: 0, y: 120, z: 0 }, { tier: 3 });
  resident.dispose();
});

test('all 6 street-life prop templates build valid Greedy-Meshed orthogonal geometries with AO and emissives', () => {
  const templates = buildVoxelStreetPropTemplates();
  const luminousExpected = new Set(['lantern', 'vending', 'stall', 'streetlamp']);

  for (const kind of STREET_PROP_KINDS) {
    const tpl = templates[kind];
    assert.ok(tpl, `missing template for ${kind}`);
    assert.ok(tpl.voxelSize >= 0.08 && tpl.voxelSize <= 0.12, `${kind}: voxelSize ${tpl.voxelSize} out of 0.08..0.12m`);
    assert.ok(tpl.raw.quadCount > 6, `${kind}: expected sculpted Greedy-Meshed quads`);
    assertStrictlyOrthogonalGeometry(tpl.geometry, `prop:${kind}`);

    // Verify baked 4-neighbor AO variation (concave pockets darkened relative to open corners)
    const vox = tpl.raw.voxels;
    let minAo = 1;
    let maxAo = 0;
    let maxEmit = 0;
    for (let i = 0; i < vox.length; i += 4) {
      const ao = vox[i + 2];
      const emit = Math.abs(vox[i + 3]);
      if (ao < minAo) minAo = ao;
      if (ao > maxAo) maxAo = ao;
      if (emit > maxEmit) maxEmit = emit;
    }
    assert.ok(minAo < maxAo, `${kind}: expected baked AO contrast (min=${minAo}, max=${maxAo})`);
    if (luminousExpected.has(kind)) {
      assert.ok(maxEmit >= 1.0, `${kind}: expected emissive voxels >= 1.0, got ${maxEmit}`);
      assert.ok(tpl.lightOffset && tpl.lightSpec, `${kind}: expected nocturnal pseudo-GI light spec`);
    }

    tpl.geometry.dispose();
  }
});

test('buildVoxelStreetProps places props cleanly off roads/water/buildings, registers VoxelPointLights, and culls >280m tiles', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 45 };

  // Synthetic Kyoto central district (Shijo-Karasuma / Kawaramachi / Gion area)
  const lines = [
    // Shijo-dori avenue (rank 3 -> 16m wide, halfWidth = 8m) running east-west at z = 0
    { kind: LINE.road, attr: 3, pts: new Float32Array([-120, 0, 120, 0, 320, 0]) },
    // Gion alley (rank 1 -> 4.5m wide, halfWidth = 2.25m) around x = 1433, z = 0
    { kind: LINE.road, attr: 1, pts: new Float32Array([1400, -40, 1400, 60]) },
    // Water channel polygon spanning x in [200..240], z in [-80..80]
    { kind: LINE.water, attr: 0, pts: new Float32Array([200, -80, 240, -80, 240, 80, 200, 80]) },
  ];

  const boxes = [];
  // Row of machiya & commercial storefronts north and south of Shijo-dori (well clear of +/-8m roadway)
  for (let i = 0; i < 12; i++) {
    const x = -100 + i * 20;
    boxes.push({
      x,
      z: 18,
      w: 10,
      d: 8,
      angle: 0,
      h: 9,
      ground: 0,
      kind: (i % 2 === 0 ? CLASS.wooden : CLASS.sturdy) | (USAGE.shop << 2),
    });
    boxes.push({
      x,
      z: -18,
      w: 10,
      d: 8,
      angle: 0,
      h: 12,
      ground: 0,
      kind: CLASS.sturdy | (USAGE.office << 2),
    });
  }
  // Machiya along Gion alley (far tile > 1200m away to test distance culling)
  for (let i = 0; i < 6; i++) {
    boxes.push({
      x: 1412,
      z: -30 + i * 16,
      w: 8,
      d: 6,
      angle: Math.PI * 0.5,
      h: 7.5,
      ground: 0,
      kind: CLASS.wooden | (USAGE.house << 2),
    });
  }

  const res = buildVoxelStreetProps(env, rig, hf, lines, { boxes, polys: [] });
  assert.ok(res.group instanceof THREE.Group);
  assert.ok(res.lights.length > 0, 'expected nocturnal pseudo-GI lights to be generated');
  assert.equal(rig.lightCount, res.lights.length, 'street-props source must be registered on VoxelLightRig');

  // Verify zero props overlap water channel [200..240] x [-80..80] or roadway centerline z in [-8..8]
  const mat4 = new THREE.Matrix4();
  const p = new THREE.Vector3();
  let totalProps = 0;
  res.group.traverse(obj => {
    if (!(obj instanceof THREE.InstancedMesh)) return;
    for (let i = 0; i < obj.count; i++) {
      obj.getMatrixAt(i, mat4);
      p.setFromMatrixPosition(mat4);
      totalProps++;
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z));
      const inWater = p.x > 200 && p.x < 240 && p.z > -80 && p.z < 80;
      assert.ok(!inWater, `prop placed inside water channel at (${p.x.toFixed(1)}, ${p.z.toFixed(1)})`);
      const onShijoRoad = p.x >= -120 && p.x <= 320 && Math.abs(p.z) < 8.0;
      assert.ok(!onShijoRoad, `prop placed on Shijo roadway at (${p.x.toFixed(1)}, ${p.z.toFixed(1)})`);
    }
  });
  assert.ok(totalProps >= 10, `expected >=10 placed street props, got ${totalProps}`);

  // Verify every registered VoxelPointLight has finite coordinates and valid radius/color
  for (const l of res.lights) {
    assert.ok(Number.isFinite(l.x) && Number.isFinite(l.y) && Number.isFinite(l.z));
    assert.ok(l.radius >= 3.5 && l.radius <= 12.5, `unexpected light radius ${l.radius}`);
    assert.ok(l.r0 > 0.1 && l.color[0] > 0 && l.color[1] > 0 && l.color[2] > 0);
  }

  // Distance culling: standing at (0, 50, 0) should show the Shijo tile and hide the Gion tile (~1400m away)
  res.update(new THREE.Vector3(0, 50, 0));
  const visAtShijo = res.group.children.filter(c => c.visible).length;
  const hidAtShijo = res.group.children.filter(c => !c.visible).length;
  assert.ok(visAtShijo >= 1, 'expected nearby Shijo tile visible');
  assert.ok(hidAtShijo >= 1, `expected distant Gion tile (> ${STREET_PROP_CULL_DISTANCE}m) culled`);

  // Standing far away at (9000, 50, 9000) should hide ALL tiles
  res.update(new THREE.Vector3(9000, 50, 9000));
  assert.equal(res.group.children.filter(c => c.visible).length, 0, 'all tiles should cull at 9 km');

  res.dispose();
  assert.equal(rig.lightCount, 0, 'dispose() should unregister street-props from VoxelLightRig');
});

test('voxel buildings restore Early-Z (zero steady/depth discard, VS campus exclusion, fade swap, resident cutout split, smart shadow signaling)', async () => {
  // 1. Steady color shader and depth shader must have ZERO discard; campus exclusion lives in VS only
  assert.doesNotMatch(VOXEL_BUILDING_STEADY_FS, /\bdiscard\s*;/, 'steady building FS must have ZERO discard for Early-Z');
  assert.doesNotMatch(VOXEL_DEPTH_FS, /\bdiscard\s*;/, 'shadow depth FS must have ZERO discard for Early-Z');
  assert.doesNotMatch(VOXEL_BUILDING_FS, /767\.5/, 'campus exclusion must be in VS, not building FS');

  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 40 };
  const city = buildVoxelCity(env, rig, hf, {
    boxes: [
      { x: 10, z: 10, w: 10, d: 7, angle: 0.25, h: 7.5, ground: 0, kind: CLASS.wooden | (USAGE.house << 2) },
      { x: 40, z: 12, w: 18, d: 14, angle: 0, h: 24, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
    ],
    polys: [
      {
        ring: new Float32Array([80, 0, 96, 0, 96, 14, 80, 14]),
        h: 18,
        ground: 0,
        kind: CLASS.sturdy | (USAGE.office << 2),
      },
    ],
  });

  // 2. Both instanced and poly vertex shaders perform clip-collapse campus exclusion
  assert.match(city.materials[0].vertexShader, /iMeta\.x > 767\.5 && uCampusDetail > \.5/);
  assert.match(city.materials[4].vertexShader, /aInfo\.x > 767\.5 && uCampusDetail > \.5/);

  // 3. Steady-state visual chunk meshes use zero-discard steady materials, stay off SHADOW_LAYER,
  // and dedicated Layer-1 shadow proxies carry zero-discard depth materials.
  const chunkMeshes = [];
  const shadowProxies = [];
  city.group.traverse(o => {
    if (!(o instanceof THREE.Mesh)) return;
    if (o.userData.isShadowProxy) shadowProxies.push(o);
    else if (o.userData.steadyMaterial) chunkMeshes.push(o);
  });
  assert.ok(chunkMeshes.length >= 4);
  assert.ok(shadowProxies.length >= 3, 'dedicated Layer-1 shadow proxy meshes must exist');
  for (const m of chunkMeshes) {
    assert.doesNotMatch(m.material.fragmentShader, /\bdiscard\s*;/, 'steady chunk mesh must use zero-discard material');
    assert.equal(m.userData.noShadowCast, true, 'visual chunk mesh must stay off SHADOW_LAYER');
    assert.equal(Object.prototype.hasOwnProperty.call(m, 'onBeforeRender'), false, 'steady chunk must not have own onBeforeRender callback');
    assert.equal(Object.prototype.hasOwnProperty.call(m, 'onAfterRender'), false, 'steady chunk must not have own onAfterRender callback');
  }
  for (const p of shadowProxies) {
    assert.ok(p.userData.depthMaterial, 'shadow proxy must define depthMaterial');
    assert.doesNotMatch(p.userData.depthMaterial.fragmentShader, /\bdiscard\s*;/, 'shadow proxy depth material must have zero discard');
  }

  // 4. Cosmetic pitched <-> stepped transition fades temporarily with discard mat, restores steady mat & returns false (no shadow rebuild)
  const cosmeticChanged = city.updateLod({ x: 10, y: 50, z: 10 }, 0, undefined, { tier: 4, dt: 0.05 });
  assert.equal(cosmeticChanged, false, 'cosmetic pitched <-> stepped roof swap should not trigger 4096 shadow rebuild');
  const fadingMeshes = chunkMeshes.filter(m => /\bdiscard\s*;/.test(m.material.fragmentShader));
  assert.ok(fadingMeshes.length >= 2, 'active fading meshes should temporarily use fade material');
  for (const m of fadingMeshes) {
    assert.equal(Object.prototype.hasOwnProperty.call(m, 'onBeforeRender'), true, 'active fading mesh should bind uLodCut callback');
  }
  // Advance past 0.28 s fade duration -> restores steady zero-discard material & detaches callbacks
  city.updateLod({ x: 10, y: 50, z: 10 }, 0, undefined, { tier: 4, dt: 0.35 });
  for (const m of chunkMeshes) {
    assert.doesNotMatch(m.material.fragmentShader, /\bdiscard\s*;/, 'finished fade must restore steady zero-discard material');
    assert.equal(Object.prototype.hasOwnProperty.call(m, 'onBeforeRender'), false, 'finished fade must clear onBeforeRender');
    assert.equal(Object.prototype.hasOwnProperty.call(m, 'onAfterRender'), false, 'finished fade must clear onAfterRender');
  }

  // 5. True near/mid -> far LOD transition DOES signal shadow invalidation (returns true)
  const farChanged = city.updateLod({ x: 10, y: 50, z: 12000 }, 0, undefined, { tier: 2, dt: 0 });
  assert.equal(farChanged, true, 'near -> far chunk switch must signal shadow rebuild');
  city.dispose();

  // 6. Resident city with regional extent assigns cutout material ONLY to chunks straddling detailBox
  const resident = await buildVoxelResidentCity(
    env,
    rig,
    hf,
    {
      boxes: [
        // Chunk (0,0): straddles detailBox [100, 100, 1000, 1000]
        { x: 120, z: 120, w: 12, d: 8, angle: 0, h: 10, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
        // Chunk (2,0) around x=3200: completely disjoint from detailBox
        { x: 3200, z: 120, w: 12, d: 8, angle: 0, h: 10, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
      ],
      polys: [],
    },
    [-500, -500, 5000, 5000],
  );
  // Before setDetailBox, every resident chunk uses zero-discard steady material & has no own onBeforeRender
  for (const child of resident.mesh.children) {
    assert.doesNotMatch(child.material.fragmentShader, /\bdiscard\s*;/);
    assert.equal(Object.prototype.hasOwnProperty.call(child, 'onBeforeRender'), false);
  }
  // Box straddles chunk (0,0) (mesh bounds x in [80..160]) and is disjoint from chunk (2,0) (x in [3160..3240])
  resident.setDetailBox([100, 100, 1000, 1000]);
  const straddling = resident.mesh.children.filter(c => /\bdiscard\s*;/.test(c.material.fragmentShader));
  const steadyDisjoint = resident.mesh.children.filter(c => !/\bdiscard\s*;/.test(c.material.fragmentShader));
  assert.equal(straddling.length, 1, 'only the straddling chunk should use the cutout material');
  assert.equal(steadyDisjoint.length, 1, 'disjoint resident chunk must stay on zero-discard steady material');
  // Clearing detailBox restores zero-discard steady material on all chunks
  resident.setDetailBox(null);
  for (const child of resident.mesh.children) {
    assert.doesNotMatch(child.material.fragmentShader, /\bdiscard\s*;/);
  }
  resident.dispose();
});
