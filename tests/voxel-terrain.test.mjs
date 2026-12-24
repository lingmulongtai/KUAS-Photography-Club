import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import { createKamoChannel } from '../src/scripts/hero/kamo-channel.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';
import { BAY_HANDOFF } from '../src/scripts/hero/geo.ts';
import { SHADOW_LAYER } from '../src/scripts/hero/shadow.ts';
import { collectWarmupEntries } from '../src/scripts/hero/shader-compile.ts';
import { VOXEL_PALETTE } from '../src/scripts/hero/voxel/voxel-palette.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import {
  BASE_TERRAIN_RENDER_ORDER,
  TERRACE_RINGS,
  TERRACE_SHELL_RENDER_ORDER,
  buildTerracedNearShell,
  buildVoxelTerrain,
  ringShelfOffset,
  sampleTerraceCellHeight,
  terraceRadialOffset,
} from '../src/scripts/hero/voxel/voxel-terrain.ts';
import {
  CROSSWALK_BAR_HEIGHT,
  ROAD_HIGH_ALTITUDE_HIDE_AGL,
  ROAD_TILE_SIZE,
  ROAD_TILE_UPDATE_THRESHOLD,
  ROAD_TILE_VISIBLE_RADIUS,
  buildVoxelRoads,
  detectRoadIntersections,
  getHistoricCobbleZone,
} from '../src/scripts/hero/voxel/voxel-roads.ts';
import {
  STREET_PROP_TILE_SIZE,
  buildVoxelStreetProps,
} from '../src/scripts/hero/voxel/voxel-street-props.ts';
import { CLASS, USAGE } from '../src/scripts/hero/buildings-data.ts';

function makeDummyTexture(w = 4, h = 4, fill = 128) {
  const data = new Uint8Array(w * h * 4).fill(fill);
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

function approxRgb(r, g, b, target, tol = 3e-3) {
  return (
    Math.abs(r - target[0]) <= tol &&
    Math.abs(g - target[1]) <= tol &&
    Math.abs(b - target[2]) <= tol
  );
}

test('terrace step quantization follows exact 0.75m / 1.5m / 2.5m steps and tapers +0.12m -> -0.15m', () => {
  assert.equal(TERRACE_RINGS[0].cellSize, 4);
  assert.equal(TERRACE_RINGS[0].stepY, 0.75);
  assert.equal(TERRACE_RINGS[1].cellSize, 8);
  assert.equal(TERRACE_RINGS[1].stepY, 1.5);
  assert.equal(TERRACE_RINGS[2].cellSize, 16);
  assert.equal(TERRACE_RINGS[2].stepY, 2.5);

  assert.ok(Math.abs(terraceRadialOffset(0) - 0.12) < 1e-6);
  assert.ok(Math.abs(terraceRadialOffset(1550) - -0.15) < 1e-6);

  // Linearly rising slope along X: verify quantized step jumps match ring.stepY exactly
  const slopedHf = {
    bounds: [-4000, -4000, 4000, 4000],
    height: (x, _z) => 40 + x * 0.15,
  };

  for (const ring of TERRACE_RINGS) {
    const probeR = ring.index === 0 ? 100 : ring.index === 1 ? 500 : 1050;
    const offset = ringShelfOffset(ring);
    const seenSteps = new Set();
    for (let x = 0; x <= 120; x += 2) {
      const s = sampleTerraceCellHeight(slopedHf, x, 0, probeR, ring);
      assert.equal(s.wet, false);
      const unoffset = s.height - offset;
      const ratio = unoffset / ring.stepY;
      assert.ok(
        Math.abs(ratio - Math.round(ratio)) < 1e-5,
        `Ring ${ring.index} height ${unoffset} is not an integer multiple of stepY=${ring.stepY}`,
      );
      seenSteps.add(Math.round(ratio));
    }
    assert.ok(seenSteps.size >= 6, `expected multiple distinct terrace steps in ring ${ring.index}`);
  }
});

test('Kamo River channel depresses voxel bed strictly < waterY - 0.8 (< waterY - 0.5) and colors stone embankments', () => {
  // Synthetic Kamo River polygon inside KAMO_BOX = [450, -3600, 1650, 1500]
  const riverRing = new Float32Array([
    1040, -900,
    1120, -900,
    1120, 400,
    1040, 400,
  ]);
  const waterLines = [{ kind: LINE.water, attr: 2, pts: riverRing }];
  const hf = {
    bounds: [-4000, -4000, 4000, 4000],
    height: (x, z) => {
      // River trough around x = 1040..1120, rising up Kyoto embankments on both sides
      const distFromCenter = Math.abs(x - 1080);
      const trough = distFromCenter < 40 ? 38.0 : 38.0 + Math.min(6.0, (distFromCenter - 40) * 0.22);
      return trough - z * 0.0015;
    },
  };
  const channel = createKamoChannel(waterLines, (x, z) => hf.height(x, z));

  // Verify cell sampler depresses every wet point strictly below waterY - 0.8 (< waterY - 0.5)
  for (let z = -600; z <= 200; z += 40) {
    const waterY = channel.level(z);
    for (const x of [1055, 1080, 1105]) {
      assert.equal(channel.contains(x, z), true);
      for (const ring of TERRACE_RINGS) {
        const sample = sampleTerraceCellHeight(hf, x, z, 120, ring, channel);
        assert.equal(sample.wet, true);
        assert.ok(
          sample.height < waterY - 0.8,
          `expected river voxel bed (${sample.height}) < waterY - 0.8 (${waterY - 0.8}) at (${x}, ${z})`,
        );
        assert.ok(sample.height < waterY - 0.5);
      }
    }
  }

  // Build full 3-ring terraced shell centered near Shijo Ohashi (1080, -25) and verify stone masonry colors
  const shell = buildTerracedNearShell(hf, { x: 1080, z: -25 }, { channel });
  assert.equal(shell.rings.length, 3);
  assert.ok(shell.totalTriangles > 0 && shell.totalTriangles < 600_000);

  const ring0Colors = shell.rings[0].raw.colors;
  let sawStoneLight = false;
  let sawStoneDark = false;
  let sawRiverMossOrGravel = false;
  for (let i = 0; i < ring0Colors.length; i += 3) {
    const r = ring0Colors[i], g = ring0Colors[i + 1], b = ring0Colors[i + 2];
    if (approxRgb(r, g, b, VOXEL_PALETTE.riverStoneLight)) sawStoneLight = true;
    if (approxRgb(r, g, b, VOXEL_PALETTE.riverStoneDark)) sawStoneDark = true;
    if (approxRgb(r, g, b, VOXEL_PALETTE.riverMoss) || approxRgb(r, g, b, VOXEL_PALETTE.riverGravel)) {
      sawRiverMossOrGravel = true;
    }
  }
  assert.ok(sawStoneLight && sawStoneDark, 'expected Kyoto stone masonry embankment colors flanking Kamo River');
  assert.ok(sawRiverMossOrGravel, 'expected river moss / gravel along lower Kamo River banks');
});

test('outer Ring 2 blends smoothly over 1370..1550m skirt and keeps 3-ring shell well under 0.6M CCW triangles', () => {
  // Realistic Kyoto basin + Higashiyama + Daimonji relief
  const kyotoHf = {
    bounds: [-9000, -7000, 6000, 6200],
    height: (x, z) => {
      const eastHill = x > 1400 ? (x - 1400) * 0.14 + 22 * Math.sin(x * 0.008) * Math.cos(z * 0.007) : 0;
      const northSlope = Math.max(0, -z * 0.006);
      return 42 + northSlope + Math.max(0, eastHill);
    },
  };

  // Check smooth outer skirt transition in Ring 2 along a radial mountain ray
  const ring2 = TERRACE_RINGS[2];
  for (const r of [1370, 1415, 1460, 1505, 1550]) {
    const s = sampleTerraceCellHeight(kyotoHf, 1400 + r, 0, r, ring2);
    assert.ok(Number.isFinite(s.height));
  }
  const atOuterEdge = sampleTerraceCellHeight(kyotoHf, 1400 + 1550, 0, 1550, ring2);
  assert.ok(
    Math.abs(atOuterEdge.height - (atOuterEdge.baseY - 0.15)) < 1e-5,
    `expected exact baseY - 0.15 at r=1550m, got ${atOuterEdge.height} vs ${atOuterEdge.baseY - 0.15}`,
  );
  // Check continuity near r = 1550 m (no 2.5 m cliff jump at the outer skirt edge)
  const preEdge = sampleTerraceCellHeight(kyotoHf, 1400 + 1546, 0, 1546, ring2);
  const baseDiff = Math.abs(atOuterEdge.baseY - preEdge.baseY);
  assert.ok(
    Math.abs(atOuterEdge.height - preEdge.height) < baseDiff + 0.12,
    'outer Ring 2 skirt must blend smoothly with zero terrace jump at the perimeter',
  );

  const t0 = performance.now();
  const shell = buildTerracedNearShell(kyotoHf, { x: 1200, z: 0 });
  const elapsedMs = performance.now() - t0;

  console.log(
    `[voxel-terrain metrics] 3-ring terraced shell: Ring0=${shell.rings[0].raw.triangleCount} tris, ` +
      `Ring1=${shell.rings[1].raw.triangleCount} tris, Ring2=${shell.rings[2].raw.triangleCount} tris, ` +
      `Total=${shell.totalTriangles} tris (${elapsedMs.toFixed(1)} ms)`,
  );

  assert.ok(shell.totalTriangles > 1000, 'expected non-empty terraced rings');
  assert.ok(
    shell.totalTriangles < 600_000,
    `expected total terraced triangles < 600,000, got ${shell.totalTriangles}`,
  );

  // Verify zero NaN and strictly CCW outward normals across all 3 rings
  for (const built of shell.rings) {
    const { positions, normals, indices } = built.raw;
    for (let i = 0; i < positions.length; i++) {
      assert.ok(Number.isFinite(positions[i]), `NaN/Inf in ring ${built.ring.index} position`);
      assert.ok(Number.isFinite(normals[i]), `NaN/Inf in ring ${built.ring.index} normal`);
    }
    for (let t = 0; t < indices.length; t += 3) {
      const i0 = indices[t] * 3;
      const i1 = indices[t + 1] * 3;
      const i2 = indices[t + 2] * 3;
      const e1x = positions[i1] - positions[i0];
      const e1y = positions[i1 + 1] - positions[i0 + 1];
      const e1z = positions[i1 + 2] - positions[i0 + 2];
      const e2x = positions[i2] - positions[i0];
      const e2y = positions[i2 + 1] - positions[i0 + 1];
      const e2z = positions[i2 + 2] - positions[i0 + 2];
      const cx = e1y * e2z - e1z * e2y;
      const cy = e1z * e2x - e1x * e2z;
      const cz = e1x * e2y - e1y * e2x;
      const dot = cx * normals[i0] + cy * normals[i0 + 1] + cz * normals[i0 + 2];
      assert.ok(dot > 0, `Ring ${built.ring.index} triangle ${t / 3} has inverted winding (dot=${dot})`);
    }
  }
});

test('buildVoxelTerrain preserves buildTerrain API, binds VoxelLightRig uniforms, and rebuilds shell > 80m', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = {
    bounds: [-3000, -3000, 3000, 3000],
    height: (x, z) => 45 + Math.sin(x * 0.01) * 4 + Math.cos(z * 0.01) * 4,
  };
  const tex = {
    aerialWide: makeDummyTexture(),
    aerialWideBox: [-3000, -3000, 3000, 3000],
    aerialCity: makeDummyTexture(),
    aerialCityBox: [-1500, -1500, 1500, 1500],
    normalFar: makeDummyTexture(),
    normalFarBox: [-3000, -3000, 3000, 3000],
    normalNear: makeDummyTexture(),
    normalNearBox: [-1500, -1500, 1500, 1500],
    photos: [[-1500, -1500, 1500, 1500]],
  };

  const terrain = buildVoxelTerrain(env, rig, hf, { x: 0, y: 80, z: 0 }, tex, 32);

  // Full buildTerrain API parity + terraceGroup & updateVoxelCamera
  for (const key of [
    'mesh',
    'terraceGroup',
    'updateVoxelCamera',
    'position',
    'setDistant',
    'uniforms',
    'recenter',
    'recenterAsync',
    'prefetchAsync',
    'cancelRecenter',
    'prepare',
    'setCacheLimit',
    'setPhoto',
    'setAerialWide',
    'setAerialCity',
    'setOuterPhoto',
    'setOuterLayer',
    'setWoodland',
    'invalidateCache',
    'setChannel',
    'getRegionalNormal',
    'setRegionalNormal',
  ]) {
    assert.ok(key in terrain, `missing buildVoxelTerrain property: ${key}`);
  }

  assert.strictEqual(terrain.uniforms.uVLPos, rig.uniforms.uVLPos);
  assert.strictEqual(terrain.uniforms.uVLCol, rig.uniforms.uVLCol);
  assert.strictEqual(terrain.uniforms.uVLN, rig.uniforms.uVLN);
  // 3 rings × 4 frustum-cullable quadrants (NW, NE, SW, SE) with Int8 normals, Uint8 colors, Uint16 indices
  assert.equal(terrain.terraceGroup.children.length, 12);
  assert.ok(terrain.mesh.children.includes(terrain.terraceGroup));

  const ring0Quad = terrain.terraceGroup.children[0];
  assert.ok(ring0Quad.geometry.getAttribute('normal').array instanceof Int8Array);
  assert.equal(ring0Quad.geometry.getAttribute('normal').normalized, true);
  assert.ok(ring0Quad.geometry.getAttribute('aColor').array instanceof Uint8Array);
  assert.equal(ring0Quad.geometry.getAttribute('aColor').normalized, true);
  assert.ok(ring0Quad.geometry.index.array instanceof Uint16Array);
  assert.ok(ring0Quad.geometry.boundingBox && ring0Quad.geometry.boundingSphere);

  const baseTile = terrain.mesh.children[0];
  const baseShader = baseTile.material.fragmentShader;
  assert.match(baseShader, /exp2\(octHi\)/);
  assert.match(baseShader, /terraceBand/);
  assert.match(baseShader, /voxelGridLine/);
  assert.match(baseShader, /sunShadow\(vWorld, n\)/);

  const ring0Before = terrain.terraceGroup.children[0].geometry;
  // Move < 80 m -> should NOT rebuild
  terrain.updateVoxelCamera(new THREE.Vector3(40, 80, 30));
  assert.strictEqual(terrain.terraceGroup.children[0].geometry, ring0Before);

  // Move > 80 m -> MUST rebuild around new camera anchor
  terrain.updateVoxelCamera(new THREE.Vector3(180, 80, -140));
  assert.notStrictEqual(terrain.terraceGroup.children[0].geometry, ring0Before);
});

test('detectRoadIntersections and buildVoxelRoads produce raised 3D crosswalks, curbs, lane marks & cobbles with orthogonal normals and >= 0.04m clearance', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = {
    bounds: [-4000, -4000, 4000, 4000],
    height: (x, z) => 42 + x * 0.008 + z * 0.005,
  };

  // Verify historic Kyoto stone-paving (`石畳`) zone lookup
  assert.equal(getHistoricCobbleZone(1010, -300), 'pontocho');
  assert.equal(getHistoricCobbleZone(1400, 120), 'hanamikoji-gion');
  assert.equal(getHistoricCobbleZone(1900, 720), 'kiyomizu-zaka');
  assert.equal(getHistoricCobbleZone(750, -10), 'shijo-promenade');
  assert.equal(getHistoricCobbleZone(700, -600), 'sanjo-teramachi');
  assert.equal(getHistoricCobbleZone(-2500, -2500), null);

  const lines = [
    // 1. Shijo-Kawaramachi style 4-way avenue intersection at (900, -20) (rank 4 E-W x rank 3 N-S)
    { kind: LINE.road, attr: 4, pts: new Float32Array([720, -20, 1060, -20]) },
    { kind: LINE.road, attr: 3, pts: new Float32Array([900, -200, 900, 160]) },
    // 2. Split-endpoint T-junction at (900, -140) (rank 2 West branch meeting Kawaramachi)
    { kind: LINE.road, attr: 2, pts: new Float32Array([760, -140, 900, -140]) },
    // 3. Historic Hanamikoji / Gion street (rank 1 inside hanamikoji-gion cobble zone)
    { kind: LINE.road, attr: 1, pts: new Float32Array([1398, -20, 1398, 180]) },
    // 4. Historic Kiyomizu-zaka sloped cobble approach (rank 2 inside kiyomizu-zaka cobble zone)
    { kind: LINE.road, attr: 2, pts: new Float32Array([1820, 680, 2040, 820]) },
    // 5. Minor rank-1 alley outside cobble zones (must NOT generate major crosswalk intersection)
    { kind: LINE.road, attr: 1, pts: new Float32Array([-800, -50, -800, 50]) },
    { kind: LINE.road, attr: 1, pts: new Float32Array([-850, 0, -750, 0]) },
    // 6. Grade-separated motorway (category 3 => attr = 3 | (3 << 4) = 51): must be excluded from crosswalks
    { kind: LINE.road, attr: 3 | (3 << 4), pts: new Float32Array([820, 60, 980, 60]) },
    // 7. Far tile avenue > 2000 m away to test 400 m spatial tile culling
    { kind: LINE.road, attr: 3, pts: new Float32Array([-2400, -2200, -2100, -2200]) },
    { kind: LINE.road, attr: 3, pts: new Float32Array([-2250, -2350, -2250, -2050]) },
  ];

  const intersections = detectRoadIntersections(lines, hf);
  assert.equal(intersections.length, 3, `expected 3 major intersections (2 near Shijo + 1 far), got ${intersections.length}`);

  const shijoKawaramachi = intersections.find((j) => Math.hypot(j.x - 900, j.z - -20) < 5);
  assert.ok(shijoKawaramachi, 'expected Shijo-Kawaramachi 4-way intersection');
  assert.equal(shijoKawaramachi.arms.length, 4);
  for (const arm of shijoKawaramachi.arms) {
    assert.ok(arm.barCount >= 4, `expected >= 4 zebra bars on major arm, got ${arm.barCount}`);
    assert.ok(arm.setback > 8, `expected pre-junction setback > 8 m, got ${arm.setback}`);
  }

  const tJunction = intersections.find((j) => Math.hypot(j.x - 900, j.z - -140) < 5);
  assert.ok(tJunction, 'expected 3-arm T-junction at (900, -140)');
  assert.equal(tJunction.arms.length, 3);

  const roads = buildVoxelRoads(env, rig, hf, lines);
  assert.equal(ROAD_TILE_SIZE, 400);
  assert.equal(ROAD_TILE_VISIBLE_RADIUS, 520);
  assert.ok(roads.tileCount >= 4);

  // Move camera to Gion / Shijo-Kawaramachi: nearby tiles visible, distant (-2250, -2200) tile culled
  roads.update(new THREE.Vector3(1150, 30, 40));
  assert.ok(roads.activeTileCount >= 2 && roads.activeTileCount <= 12);

  // Also activate Kiyomizu-zaka tile so we inspect sloped cobbles too
  roads.update(new THREE.Vector3(1350, 50, 350));
  const visibleNear = roads.group.children.filter((m) => m.visible);
  assert.ok(visibleNear.length >= 2);

  // Re-center on Shijo-Kawaramachi + Gion to inspect crosswalks, lane marks, curbs, and cobbles together
  roads.update(new THREE.Vector3(1120, 30, 20));
  const activeMeshes = roads.group.children.filter((m) => m.visible);

  console.log(
    `[voxel-roads metrics] Indexed ${roads.tileCount} x 400m tiles, ` +
      `active within 520m=${roads.activeTileCount} tiles, activeTriangles=${roads.activeTriangleCount}`,
  );

  let totalVerts = 0;
  let totalQuads = 0;
  let minClearance = Infinity;
  let maxClearance = -Infinity;
  let sawCrosswalk = false;
  let sawLaneMark = false;
  let sawCurbTop = false;
  let sawCurbShade = false;
  const cobbleTonesSeen = [false, false, false];

  for (const mesh of activeMeshes) {
    const geo = mesh.geometry;
    const pos = geo.getAttribute('position').array;
    const nAttr = geo.getAttribute('normal');
    const cAttr = geo.getAttribute('aColor');
    const nrm = nAttr.array;
    const vox = geo.getAttribute('aVoxel').array;
    const idx = geo.index.array;
    const nLenTol = nAttr.normalized ? 1e-2 : 1e-4;

    assert.equal(pos.length, nrm.length);
    assert.equal(pos.length, cAttr.array.length);

    for (let i = 0, v = 0; i < pos.length; i += 3, v++) {
      const x = pos[i], y = pos[i + 1], z = pos[i + 2];
      const nx = nAttr.getX(v), ny = nAttr.getY(v), nz = nAttr.getZ(v);
      const r = cAttr.getX(v), g = cAttr.getY(v), b = cAttr.getZ(v);

      assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), 'NaN/Inf in road vertex position');
      assert.ok(Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz), 'NaN/Inf in road vertex normal');

      // Unit normal & strictly orthogonal top (+Y) or vertical side (ny === 0)
      const nLen = Math.hypot(nx, ny, nz);
      assert.ok(Math.abs(nLen - 1) < nLenTol, `non-unit normal length ${nLen}`);
      const isHorizontalTop = Math.abs(nx) < 1e-5 && Math.abs(ny - 1) < 1e-5 && Math.abs(nz) < 1e-5;
      const isVerticalSide = Math.abs(ny) < 1e-5 && Math.abs(Math.hypot(nx, nz) - 1) < nLenTol;
      assert.ok(isHorizontalTop || isVerticalSide, `non-orthogonal normal (${nx}, ${ny}, ${nz})`);

      // Positive elevation clearance >= 0.04 m above ground at every vertex
      const groundY = hf.height(x, z);
      const clearance = y - groundY;
      assert.ok(
        clearance >= 0.04,
        `expected road geometry clearance >= 0.04m above ground, got ${clearance.toFixed(4)}m at (${x.toFixed(1)}, ${z.toFixed(1)})`,
      );
      if (clearance < minClearance) minClearance = clearance;
      if (clearance > maxClearance) maxClearance = clearance;

      if (approxRgb(r, g, b, VOXEL_PALETTE.crosswalk)) sawCrosswalk = true;
      if (approxRgb(r, g, b, VOXEL_PALETTE.laneMark)) sawLaneMark = true;
      if (approxRgb(r, g, b, VOXEL_PALETTE.curbTop)) sawCurbTop = true;
      if (approxRgb(r, g, b, VOXEL_PALETTE.curbShade)) sawCurbShade = true;
      for (let cIdx = 0; cIdx < 3; cIdx++) {
        if (approxRgb(r, g, b, VOXEL_PALETTE.cobble[cIdx])) cobbleTonesSeen[cIdx] = true;
      }
      totalVerts++;
    }

    for (let i = 0; i < vox.length; i++) {
      assert.ok(Number.isFinite(vox[i]), 'NaN/Inf in road aVoxel attribute');
    }

    // Verify every extruded 5-face box has mutually orthogonal face normals & outward CCW winding
    assert.equal(pos.length / 3 % 20, 0, 'each extruded 3D prism emits 5 quads = 20 vertices');
    for (let bBase = 0; bBase < pos.length / 3; bBase += 20) {
      const topN = [nAttr.getX(bBase), nAttr.getY(bBase), nAttr.getZ(bBase)];
      const frontN = [nAttr.getX(bBase + 4), nAttr.getY(bBase + 4), nAttr.getZ(bBase + 4)];
      const rightN = [nAttr.getX(bBase + 12), nAttr.getY(bBase + 12), nAttr.getZ(bBase + 12)];
      const dotTF = topN[0] * frontN[0] + topN[1] * frontN[1] + topN[2] * frontN[2];
      const dotTR = topN[0] * rightN[0] + topN[1] * rightN[1] + topN[2] * rightN[2];
      const dotFR = frontN[0] * rightN[0] + frontN[1] * rightN[1] + frontN[2] * rightN[2];
      assert.ok(Math.abs(dotTF) < 1e-5 && Math.abs(dotTR) < 1e-5 && Math.abs(dotFR) < 1e-5, 'box face normals must be mutually orthogonal');

      // Check vertical 3D extrusion thickness (not flat coplanar < 2 cm)
      const boxTopY = pos[bBase * 3 + 1];
      const boxBotY = pos[(bBase + 4) * 3 + 1];
      assert.ok(
        boxTopY - boxBotY >= 0.03,
        `expected extruded 3D relief >= 3 cm, got ${((boxTopY - boxBotY) * 100).toFixed(1)} cm`,
      );
      if (approxRgb(cAttr.getX(bBase), cAttr.getY(bBase), cAttr.getZ(bBase), VOXEL_PALETTE.crosswalk)) {
        // Crosswalk bar (0.06 m) or stop bar (0.05 m)
        assert.ok(boxTopY - boxBotY >= 0.049 && boxTopY - boxBotY <= CROSSWALK_BAR_HEIGHT + 0.002);
      }
    }

    for (let t = 0; t < idx.length; t += 3) {
      const i0 = idx[t] * 3, i1 = idx[t + 1] * 3, i2 = idx[t + 2] * 3;
      const e1x = pos[i1] - pos[i0], e1y = pos[i1 + 1] - pos[i0 + 1], e1z = pos[i1 + 2] - pos[i0 + 2];
      const e2x = pos[i2] - pos[i0], e2y = pos[i2 + 1] - pos[i0 + 1], e2z = pos[i2 + 2] - pos[i0 + 2];
      const cx = e1y * e2z - e1z * e2y;
      const cy = e1z * e2x - e1x * e2z;
      const cz = e1x * e2y - e1y * e2x;
      const dot = cx * nrm[i0] + cy * nrm[i0 + 1] + cz * nrm[i0 + 2];
      assert.ok(dot > 0, `road triangle ${t / 3} has inverted CCW winding`);
    }
    totalQuads += idx.length / 6;
  }

  assert.ok(totalVerts > 200 && totalQuads > 50);
  assert.ok(minClearance >= 0.04 && maxClearance >= 0.25);
  assert.ok(sawCrosswalk, 'expected raised 3D white crosswalk bars');
  assert.ok(sawLaneMark, 'expected raised 3D lane markings');
  assert.ok(sawCurbTop && sawCurbShade, 'expected raised 3D stone curbs');
  assert.deepEqual(cobbleTonesSeen, [true, true, true], 'expected all 3 VOXEL_PALETTE.cobble tones in historic Kyoto zones');

  // Move camera to distant tile (-2250, -2200) -> Gion tiles hide, far tile activates
  roads.update(new THREE.Vector3(-2250, 30, -2200));
  assert.equal(roads.activeTileCount, 1);
  assert.ok(roads.activeTriangleCount > 0);

  roads.dispose();
  assert.equal(roads.group.children.length, 0);
  assert.equal(roads.activeTileCount, 0);
});

test('buildVoxelTerrain splits Early-Z opaque vs cutout tiles, sets leaf renderOrders, and keeps terrace rings off SHADOW_LAYER', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  // Wide Kansai bounds covering both Kamo River and Osaka BAY_HANDOFF (-20500, 27500)
  const hf = {
    bounds: [-28000, -10000, 10000, 34000],
    height: (x, z) => 42 + Math.sin(x * 0.002) * 5 + Math.cos(z * 0.002) * 5,
  };
  const tex = {
    aerialWide: makeDummyTexture(),
    aerialWideBox: [-28000, -10000, 10000, 34000],
    aerialCity: makeDummyTexture(),
    aerialCityBox: [-4000, -4000, 4000, 4000],
    normalFar: makeDummyTexture(),
    normalFarBox: [-28000, -10000, 10000, 34000],
    normalNear: makeDummyTexture(),
    normalNearBox: [-4000, -4000, 4000, 4000],
    photos: [[-4000, -4000, 4000, 4000]],
  };

  // segments = 256 => 4 x 4 = 16 near tiles + 1 distant mesh + terraceGroup
  const terrain = buildVoxelTerrain(env, rig, hf, { x: 1000, y: 80, z: 0 }, tex, 256);

  assert.strictEqual(terrain.uniforms.uVLBounds, rig.uniforms.uVLBounds);
  assert.equal(terrain.opaqueTerrainMaterial.depthFunc, THREE.LessDepth);
  assert.equal(terrain.cutoutTerrainMaterial.depthFunc, THREE.LessDepth);

  // Opaque terrain shader MUST have zero `discard;` (full hardware Early-Z)
  assert.doesNotMatch(terrain.opaqueTerrainMaterial.fragmentShader, /\bdiscard\b/);
  assert.doesNotMatch(terrain.opaqueTerrainMaterial.fragmentShader, /\bbayDiscard\b/);
  assert.match(terrain.opaqueTerrainMaterial.fragmentShader, /uVLBounds\.w/);
  // Cutout terrain shader preserves Kamo River + Bay discard
  assert.match(terrain.cutoutTerrainMaterial.fragmentShader, /if \(river\.r > \.5 \|\| bayDiscard\) discard;/);
  assert.match(terrain.cutoutTerrainMaterial.fragmentShader, /uVLBounds\.w/);

  const leafBaseTiles = terrain.mesh.children.filter(
    (c) => c instanceof THREE.Mesh && c.frustumCulled !== false,
  );
  const distantMesh = terrain.mesh.children.find(
    (c) => c instanceof THREE.Mesh && c.frustumCulled === false,
  );
  assert.equal(leafBaseTiles.length, 16);
  assert.ok(distantMesh);
  assert.strictEqual(distantMesh.material, terrain.cutoutTerrainMaterial);
  assert.equal(distantMesh.renderOrder, BASE_TERRAIN_RENDER_ORDER);

  // Leaf renderOrder = 12 on base tiles, 1 on terraceGroup leaf ringMeshes, and zero SHADOW_LAYER on ringMeshes
  for (const tile of leafBaseTiles) {
    assert.equal(tile.renderOrder, BASE_TERRAIN_RENDER_ORDER);
    assert.strictEqual(tile.material, terrain.opaqueTerrainMaterial, 'no cutout active initially');
  }
  for (const rm of terrain.terraceGroup.children) {
    assert.equal(rm.renderOrder, TERRACE_SHELL_RENDER_ORDER);
    assert.equal(rm.layers.isEnabled(SHADOW_LAYER), false, 'terrace rings must not cast sun shadows');
  }

  // Even if an external traversal (like scene.ts casts(terrain.mesh)) enables SHADOW_LAYER, updateVoxelCamera clears it
  for (const rm of terrain.terraceGroup.children) rm.layers.enable(SHADOW_LAYER);
  terrain.updateVoxelCamera(new THREE.Vector3(1000, 80, 0));
  for (const rm of terrain.terraceGroup.children) {
    assert.equal(rm.layers.isEnabled(SHADOW_LAYER), false);
  }

  // Enabling Kamo channel switches ONLY tiles overlapping KAMO_BOX to cutoutTerrainMaterial
  const riverRing = new Float32Array([1040, -900, 1120, -900, 1120, 400, 1040, 400]);
  const channel = createKamoChannel([{ kind: LINE.water, attr: 2, pts: riverRing }], (x, z) => hf.height(x, z));
  terrain.setChannel(channel, makeDummyTexture());

  const cutoutAfterKamo = leafBaseTiles.filter((t) => t.material === terrain.cutoutTerrainMaterial);
  const opaqueAfterKamo = leafBaseTiles.filter((t) => t.material === terrain.opaqueTerrainMaterial);
  assert.ok(cutoutAfterKamo.length >= 1, 'expected at least 1 tile overlapping KAMO_BOX to use cutout shader');
  assert.ok(opaqueAfterKamo.length > cutoutAfterKamo.length, 'majority of tiles must stay Early-Z opaque');

  // Direct mutation of uBayHandoff (matching scene.ts) switches BAY_HANDOFF tiles on next updateVoxelCamera
  terrain.uniforms.uBayHandoff.value = 1;
  terrain.updateVoxelCamera(new THREE.Vector3(1000, 80, 0));
  const bayTiles = leafBaseTiles.filter((t) => {
    const bb = t.geometry.boundingBox;
    return bb && bb.min.x < BAY_HANDOFF.x && bb.max.z > BAY_HANDOFF.z;
  });
  assert.ok(bayTiles.length >= 1);
  for (const bt of bayTiles) {
    assert.strictEqual(bt.material, terrain.cutoutTerrainMaterial);
  }
  const opaqueAfterBay = leafBaseTiles.filter((t) => t.material === terrain.opaqueTerrainMaterial);
  assert.ok(opaqueAfterBay.length >= 4, 'non-Kamo/non-Bay tiles remain Early-Z opaque');

  // Warmup traversal discovers BOTH opaque & cutout terrain programs plus unified static voxel program
  const warmupKeys = new Set(collectWarmupEntries(terrain.mesh).map((e) => e.material.customProgramCacheKey?.()));
  assert.ok(warmupKeys.has(terrain.opaqueTerrainMaterial.customProgramCacheKey()));
  assert.ok(warmupKeys.has(terrain.cutoutTerrainMaterial.customProgramCacheKey()));
  assert.ok(warmupKeys.has('voxel-std-static-opaque'));

  terrain.dispose();
});

test('buildVoxelRoads warms shader upfront, paces 1 tile/frame nearest-first, hides >260m AGL, early-outs <20m, and disables SHADOW_LAYER', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = {
    bounds: [-4000, -4000, 4000, 4000],
    height: () => 40,
  };
  const lines = [
    // Span across 4 adjacent 400 m tiles around (400, 400)
    { kind: LINE.road, attr: 3, pts: new Float32Array([100, 350, 700, 350]) },
    { kind: LINE.road, attr: 3, pts: new Float32Array([350, 100, 350, 700]) },
    { kind: LINE.road, attr: 3, pts: new Float32Array([450, 100, 450, 700]) },
    { kind: LINE.road, attr: 3, pts: new Float32Array([100, 450, 700, 450]) },
  ];

  const roads = buildVoxelRoads(env, rig, hf, lines, undefined, { maxBuildsPerFrame: 1 });
  assert.equal(ROAD_TILE_UPDATE_THRESHOLD, 20);
  assert.equal(ROAD_HIGH_ALTITUDE_HIDE_AGL, 260);
  assert.ok(roads.tileCount >= 4);

  // Warmup proxy exists inside roads.group BEFORE the first update() call so prepare(vRoads.group) links the shader
  const warmupEntries = collectWarmupEntries(roads.group);
  assert.ok(
    warmupEntries.some((e) => e.material === roads.material && e.material.name === 'voxel-roads-3d' && e.material.customProgramCacheKey?.() === 'voxel-std-static-opaque'),
    'prepare(vRoads.group) must discover voxel-roads-3d shader sharing voxel-std-static-opaque before first update()',
  );
  assert.equal(roads.warmupMesh.visible, false);

  // Paced 1-tile-per-frame build near (200, 50, 200) -> nearest tile (0,0) built first!
  const camNear = new THREE.Vector3(200, 50, 200);
  roads.update(camNear);
  assert.equal(roads.activeTileCount, 1, 'first frame must build at most 1 road tile');
  assert.equal(roads.hasPendingBuilds, true, 'remaining nearby tiles must defer to subsequent frames');
  const firstBuilt = roads.group.children.find((m) => m.visible);
  assert.equal(firstBuilt?.name, 'voxel-road-tile-0_0', 'nearest unbuilt tile must build first');
  assert.equal(firstBuilt?.layers.isEnabled(SHADOW_LAYER), false, 'road markings must never enable SHADOW_LAYER');

  // Subsequent stationary frames stream 1 more tile each until all in-range tiles are built
  let frames = 1;
  while (roads.hasPendingBuilds && frames < 16) {
    const prevCount = roads.activeTileCount;
    roads.update(camNear);
    assert.ok(roads.activeTileCount <= prevCount + 1, 'must build at most 1 tile per frame');
    frames++;
  }
  assert.equal(roads.hasPendingBuilds, false);
  assert.ok(roads.activeTileCount >= 4);

  // Verify NO road mesh enables SHADOW_LAYER
  for (const child of roads.group.children) {
    assert.equal(child.layers.isEnabled(SHADOW_LAYER), false);
  }

  // High altitude (> 260 m AGL -> y = 40 + 300 = 340) hides all road tiles immediately
  roads.update(new THREE.Vector3(200, 340, 200));
  assert.equal(roads.activeTileCount, 0);
  assert.equal(roads.group.children.filter((m) => m.visible).length, 0);

  // Descending back below 235 m AGL restores road tiles cleanly
  roads.update(new THREE.Vector3(200, 60, 200));
  assert.ok(roads.activeTileCount >= 4);

  roads.dispose();
  assert.equal(roads.group.children.length, 0);
});

test('buildVoxelStreetProps batches into 1000m tiles with zero SHADOW_LAYER and high-altitude/stationary early-outs', () => {
  assert.equal(STREET_PROP_TILE_SIZE, 1000);
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = { height: () => 45 };
  const lines = [
    { kind: LINE.road, attr: 3, pts: new Float32Array([-80, 0, 220, 0]) },
  ];
  const boxes = [];
  for (let i = 0; i < 8; i++) {
    boxes.push({
      x: -60 + i * 30,
      z: 18,
      w: 10,
      d: 8,
      angle: 0,
      h: 9,
      ground: 0,
      kind: CLASS.wooden | (USAGE.shop << 2),
    });
  }

  const res = buildVoxelStreetProps(env, rig, hf, lines, { boxes, polys: [] });
  let instCount = 0;
  res.group.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) {
      instCount++;
      assert.equal(obj.layers.isEnabled(SHADOW_LAYER), false, 'sub-texel street props must not enable SHADOW_LAYER');
    }
  });
  assert.ok(instCount >= 1);

  // Low altitude shows nearby tiles
  res.update(new THREE.Vector3(50, 55, 0));
  const visLow = res.group.children.filter((c) => c.visible).length;
  assert.ok(visLow >= 1);

  // High altitude (> 300 m AGL -> y = 45 + 340 = 385) hides all prop tiles
  res.update(new THREE.Vector3(50, 385, 0));
  assert.equal(res.group.children.filter((c) => c.visible).length, 0);

  res.dispose();
});
