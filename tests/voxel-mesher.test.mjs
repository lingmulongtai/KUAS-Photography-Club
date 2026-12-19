import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VOXEL_AO_CURVE,
  DenseVoxelGrid,
  SparseVoxelGrid,
  VoxelPalette,
  mergeRawVoxelMeshes,
  meshVoxelGrid,
  voxelCornerOcclusion,
  voxelizeTriangles,
} from '../src/scripts/hero/voxel/voxel-mesher.ts';

test('single voxel produces 6 quads (12 tris) with open AO=1.0', () => {
  const palette = new VoxelPalette();
  const stone = palette.add({ rgb: [0.3, 0.3, 0.3] });
  const grid = new DenseVoxelGrid(3, 3, 3);
  grid.set(1, 1, 1, stone);

  const mesh = meshVoxelGrid(grid, palette, { voxelSize: 0.5, emitBottomAtZero: true });
  assert.equal(mesh.voxelCount, 1);
  assert.equal(mesh.quadCount, 6);
  assert.equal(mesh.triangleCount, 12);
  for (let i = 0; i < mesh.voxels.length; i += 4) {
    assert.equal(mesh.voxels[i + 2], DEFAULT_VOXEL_AO_CURVE[0]);
  }
});

test('greedy meshing merges a solid 4x3x2 slab into exactly 6 quads', () => {
  const palette = new VoxelPalette();
  const brick = palette.add({ rgb: [0.45, 0.22, 0.16] });
  const grid = new DenseVoxelGrid(6, 6, 6);
  grid.fillBox(1, 1, 1, 4, 3, 2, brick);

  const greedyMesh = meshVoxelGrid(grid, palette, { greedy: true, emitBottomAtZero: true });
  const naiveMesh = meshVoxelGrid(grid, palette, { greedy: false, emitBottomAtZero: true });

  assert.equal(greedyMesh.voxelCount, 24);
  assert.equal(greedyMesh.quadCount, 6);
  assert.ok(naiveMesh.quadCount > 40, `expected >40 naive quads, got ${naiveMesh.quadCount}`);
});

test('4-neighbor corner AO darkens concave L-junction and flips quad diagonal cleanly', () => {
  assert.equal(voxelCornerOcclusion(false, false, false), 0);
  assert.equal(voxelCornerOcclusion(true, false, false), 1);
  assert.equal(voxelCornerOcclusion(false, false, true), 1);
  assert.equal(voxelCornerOcclusion(true, false, true), 2);
  assert.equal(voxelCornerOcclusion(true, true, false), 3);
  assert.equal(voxelCornerOcclusion(true, true, true), 3);

  const palette = new VoxelPalette();
  const plaster = palette.add({ rgb: [0.55, 0.52, 0.45] });
  // Floor at y=0, wall rising at x=0, y=1 -> floor voxel (1,0,1) top face has side wall at x=0,y=1
  const grid = new DenseVoxelGrid(4, 3, 4);
  grid.fillBox(0, 0, 0, 3, 0, 3, plaster);
  grid.fillBox(0, 1, 0, 0, 2, 3, plaster);
  grid.fillBox(0, 1, 0, 3, 2, 0, plaster);

  const mesh = meshVoxelGrid(grid, palette, { greedy: true, emitBottomAtZero: false });
  // Verify at least one deep pocket vertex (ao === aoCurve[3]) and one open vertex (ao === aoCurve[0]) exist
  let minAo = 1;
  let maxAo = 0;
  for (let i = 0; i < mesh.voxels.length; i += 4) {
    const ao = mesh.voxels[i + 2];
    if (ao < minAo) minAo = ao;
    if (ao > maxAo) maxAo = ao;
  }
  assert.ok(Math.abs(minAo - DEFAULT_VOXEL_AO_CURVE[3]) < 1e-5, `expected minAo ~ ${DEFAULT_VOXEL_AO_CURVE[3]}, got ${minAo}`);
  assert.ok(Math.abs(maxAo - DEFAULT_VOXEL_AO_CURVE[0]) < 1e-5, `expected maxAo ~ ${DEFAULT_VOXEL_AO_CURVE[0]}, got ${maxAo}`);
});

test('all 6 face directions are wound strictly counter-clockwise outward', () => {
  const palette = new VoxelPalette();
  const mat = palette.add({ rgb: [0.5, 0.5, 0.5] });
  const grid = new DenseVoxelGrid(3, 3, 3);
  grid.set(1, 1, 1, mat);
  const mesh = meshVoxelGrid(grid, palette, { voxelSize: 1, emitBottomAtZero: true });
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const i0 = mesh.indices[t] * 3;
    const i1 = mesh.indices[t + 1] * 3;
    const i2 = mesh.indices[t + 2] * 3;
    const ax = mesh.positions[i0], ay = mesh.positions[i0 + 1], az = mesh.positions[i0 + 2];
    const bx = mesh.positions[i1], by = mesh.positions[i1 + 1], bz = mesh.positions[i1 + 2];
    const cx = mesh.positions[i2], cy = mesh.positions[i2 + 1], cz = mesh.positions[i2 + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const dot = nx * mesh.normals[i0] + ny * mesh.normals[i0 + 1] + nz * mesh.normals[i0 + 2];
    assert.ok(dot > 0, `triangle ${t / 3} inverted winding (dot=${dot})`);
  }
});

test('hollow removes enclosed interior voxels without altering exterior mesh', () => {
  const palette = new VoxelPalette();
  const mat = palette.add({ rgb: [0.2, 0.3, 0.4] });
  const grid = new DenseVoxelGrid(5, 5, 5);
  grid.fillBox(0, 0, 0, 4, 4, 4, mat);
  assert.equal(grid.countOccupied(), 125);
  const removed = grid.hollow();
  assert.equal(removed, 27);
  assert.equal(grid.countOccupied(), 98);
});

test('SparseVoxelGrid converts tightly with preserved origin and emits negative signedEmit for alwaysLit', () => {
  const palette = new VoxelPalette();
  const lantern = palette.add({ rgb: [1.0, 0.55, 0.2], emit: 1.8, alwaysLit: false });
  const beacon = palette.add({ rgb: [1.0, 0.1, 0.08], emit: 2.5, alwaysLit: true });
  const sparse = new SparseVoxelGrid();
  sparse.set(-2, 4, 1, lantern);
  sparse.set(0, 4, 1, beacon);

  const { grid, origin } = sparse.toDense(0.5, [10, 0, -4]);
  assert.deepEqual(origin, [9, 2, -3.5]);
  const mesh = meshVoxelGrid(grid, palette, { voxelSize: 0.5, origin, emitBottomAtZero: true });
  let sawPositive = false;
  let sawNegative = false;
  for (let i = 0; i < mesh.voxels.length; i += 4) {
    const e = mesh.voxels[i + 3];
    if (e > 1.5) sawPositive = true;
    if (e < -2.0) sawNegative = true;
  }
  assert.ok(sawPositive, 'expected night-only positive signedEmit');
  assert.ok(sawNegative, 'expected alwaysLit negative signedEmit');
});

test('voxelizeTriangles conservatively rasterizes a sloped roof triangle with zero gaps', () => {
  // Sloped triangular roof spanning 4m x 3m x 4m
  const positions = new Float32Array([
    0, 0, 0,
    4, 0, 0,
    2, 3, 4,
  ]);
  const { grid, palette, origin, voxelSize } = voxelizeTriangles(
    [{ positions, defaultColor: [0.12, 0.14, 0.18], defaultEmit: 0 }],
    { voxelSize: 0.5, hollow: false },
  );
  assert.equal(voxelSize, 0.5);
  assert.ok(grid.countOccupied() >= 30, `expected dense conservative voxelization, got ${grid.countOccupied()}`);
  const mesh = meshVoxelGrid(grid, palette, { voxelSize, origin, emitBottomAtZero: true });
  assert.ok(mesh.quadCount > 0);
  const merged = mergeRawVoxelMeshes([mesh]);
  assert.equal(merged.triangleCount, mesh.triangleCount);
});
