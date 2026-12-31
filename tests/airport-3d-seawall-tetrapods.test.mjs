import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const Module = require('node:module');

function loadSeawallAirportsBundle() {
  const result = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export * as THREE from 'three';
        export { createEnv } from './src/scripts/hero/env.ts';
        export {
          KANSAI_OFFSHORE_SEAWALLS,
          buildKansaiTetrapodPlacements,
          buildKansaiTetrapodReefMesh,
          createTetrapodGeometry,
          pushArmoredSeawallEmbankment,
        } from './src/scripts/hero/airport-seawall.ts';
        export { buildKansaiAirports } from './src/scripts/hero/airports.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
  });
  const mod = new Module(import.meta.url);
  mod.filename = import.meta.filename;
  mod.paths = require.resolve.paths('three') ?? [];
  mod._compile(result.outputFiles[0].text, import.meta.filename);
  return mod.exports;
}

const {
  THREE,
  createEnv,
  KANSAI_OFFSHORE_SEAWALLS,
  buildKansaiTetrapodPlacements,
  buildKansaiTetrapodReefMesh,
  createTetrapodGeometry,
  pushArmoredSeawallEmbankment,
  buildKansaiAirports,
} = loadSeawallAirportsBundle();

test('createTetrapodGeometry produces a valid 4-legged 3D concrete tetrapod mesh with crotch AO', () => {
  const geo = createTetrapodGeometry();
  const pos = geo.getAttribute('position');
  const nrm = geo.getAttribute('normal');
  const ao = geo.getAttribute('aAo');

  assert.ok(pos && nrm && ao, 'tetrapod geometry must expose position, normal, and aAo attributes');
  assert.ok(pos.count >= 180 && pos.count % 3 === 0, `expected >= 60 triangles, got ${pos.count / 3}`);
  assert.equal(nrm.count, pos.count);
  assert.equal(ao.count, pos.count);
  assert.ok(geo.boundingSphere && Number.isFinite(geo.boundingSphere.radius) && geo.boundingSphere.radius > 1.0);

  for (let i = 0; i < pos.count; i++) {
    assert.ok(Number.isFinite(pos.getX(i)) && Number.isFinite(pos.getY(i)) && Number.isFinite(pos.getZ(i)));
    const nl = Math.hypot(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
    assert.ok(Math.abs(nl - 1) < 1e-3, `non-unit normal at vertex ${i}: len=${nl}`);
    const vAo = ao.getX(i);
    assert.ok(vAo >= 0 && vAo <= 1.01, `aAo out of range at vertex ${i}: ${vAo}`);
  }
  geo.dispose();
});

test('buildKansaiTetrapodPlacements deterministically rings KIX 1, KIX 2, and Kobe Airport with hero-edge density', () => {
  const a = buildKansaiTetrapodPlacements(KANSAI_OFFSHORE_SEAWALLS, () => 2.2);
  const b = buildKansaiTetrapodPlacements(KANSAI_OFFSHORE_SEAWALLS, () => 2.2);

  assert.equal(a.length, b.length, 'tetrapod placement must be deterministic');
  assert.ok(a.length >= 4000 && a.length <= 12000, `expected dense yet lightweight reef count, got ${a.length}`);

  const byIsland = { kix1: 0, kix2: 0, ukb: 0 };
  for (let i = 0; i < a.length; i++) {
    const p = a[i];
    byIsland[p.islandId]++;
    assert.equal(p.x, b[i].x);
    assert.equal(p.y, b[i].y);
    assert.equal(p.z, b[i].z);
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z));
    assert.ok(p.scale >= 1.8 && p.scale <= 4.0, `unexpected tetrapod scale ${p.scale}`);
    assert.ok(p.y >= -0.5 && p.y <= 4.0, `tetrapod elevation out of coastal band: ${p.y}`);
  }
  assert.ok(byIsland.kix1 > 2500, `KIX 1 should carry dense 3-tier hero armor, got ${byIsland.kix1}`);
  assert.ok(byIsland.kix2 > 700, `KIX 2 should carry armored reef blocks, got ${byIsland.kix2}`);
  assert.ok(byIsland.ukb > 600, `UKB should carry armored reef blocks, got ${byIsland.ukb}`);
});

test('pushArmoredSeawallEmbankment emits outward-wound quads and lowers parapet inside runway approach corridor', () => {
  const quads = [];
  const kix1 = KANSAI_OFFSHORE_SEAWALLS[0];
  pushArmoredSeawallEmbankment(
    (p0, p1, p2, p3, n, rgb, em, gl, sf) => quads.push({ p0, p1, p2, p3, n, rgb, em, gl, sf }),
    kix1,
    4,
    2,
    0,
    () => 2.1,
  );
  assert.ok(quads.length >= 200, `expected subdivided seawall quads, got ${quads.length}`);

  let maxApproachCorridorY = -Infinity;
  let maxNonApproachParapetY = -Infinity;
  for (const q of quads) {
    const nl = Math.hypot(q.n[0], q.n[1], q.n[2]);
    assert.ok(Math.abs(nl - 1) < 1e-3, `seawall normal not unit length: ${nl}`);
    // Verify quad winding matches desired normal
    const ux = q.p1[0] - q.p0[0], uy = q.p1[1] - q.p0[1], uz = q.p1[2] - q.p0[2];
    const vx = q.p2[0] - q.p0[0], vy = q.p2[1] - q.p0[1], vz = q.p2[2] - q.p0[2];
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    assert.ok(cx * q.n[0] + cy * q.n[1] + cz * q.n[2] >= -1e-4, 'seawall quad wound inward');

    const mx = (q.p0[0] + q.p1[0] + q.p2[0] + q.p3[0]) * 0.25;
    const mz = (q.p0[2] + q.p1[2] + q.p2[2] + q.p3[2]) * 0.25;
    const along = (mx - kix1.center[0]) * kix1.ux + (mz - kix1.center[1]) * kix1.uz;
    const across = (mx - kix1.center[0]) * kix1.rx + (mz - kix1.center[1]) * kix1.rz;
    const topY = Math.max(q.p0[1], q.p1[1], q.p2[1], q.p3[1]);
    if (along < -2050 && Math.abs(across) < 120) {
      maxApproachCorridorY = Math.max(maxApproachCorridorY, topY);
    } else if (Math.abs(along) < 1000 && across > 120) {
      maxNonApproachParapetY = Math.max(maxNonApproachParapetY, topY);
    }
  }
  assert.ok(
    maxApproachCorridorY < maxNonApproachParapetY - 0.5,
    `runway 06R approach corridor curb (${maxApproachCorridorY.toFixed(2)}m) must stay lower than side seawall parapet (${maxNonApproachParapetY.toFixed(2)}m)`,
  );
});

test('buildKansaiTetrapodReefMesh shares 1 ShaderMaterial across tightly culled KIX & UKB InstancedMeshes with valid GLSL', () => {
  const env = createEnv();
  const reef = buildKansaiTetrapodReefMesh(env, () => 2.0);
  assert.equal(reef.name, 'kansai-airports-tetrapods');

  const meshes = [];
  reef.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) meshes.push(obj);
  });
  assert.equal(meshes.length, 2, 'expected 2 culled InstancedMesh clusters (KIX & UKB)');
  assert.equal(meshes[0].material, meshes[1].material, 'KIX & UKB tetrapods must share 1 ShaderMaterial');

  const mat = meshes[0].material;
  assert.ok(mat instanceof THREE.ShaderMaterial);
  assert.equal(mat.customProgramCacheKey(), 'airport-tetrapod-v1');

  // Guard against inverted GLSL smoothstep(edge0, edge1, x) with literal edge0 >= edge1
  for (const m of mat.fragmentShader.matchAll(/smoothstep\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g)) {
    const e0 = Number(m[1]);
    const e1 = Number(m[2]);
    assert.ok(e0 < e1, `inverted smoothstep(${e0}, ${e1}, ...) in tetrapod fragment shader`);
  }

  for (const im of meshes) {
    assert.ok(im.frustumCulled, `${im.name} should be frustum-culled`);
    assert.ok(im.boundingSphere && im.boundingSphere.radius > 1000 && im.boundingSphere.radius < 6000);
    im.geometry.dispose();
  }
  mat.dispose();
});

test('buildKansaiAirports mounts 3D seawalls, tetrapod reefs, KIX/UKB terminals, parked airliners, and Rinku Gate Tower cleanly', () => {
  const env = createEnv();
  const group = buildKansaiAirports(env, () => 2.2);
  assert.equal(group.name, 'kansai-airports');

  let tetrapodInstances = 0;
  let solidVerts = 0;
  let maxStructureY = 0;
  group.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh && obj.name.startsWith('kansai-airports-tetrapods')) {
      tetrapodInstances += obj.count;
    } else if (obj instanceof THREE.Mesh && obj.name.startsWith('kansai-airports-structures-')) {
      const pos = obj.geometry.getAttribute('position');
      assert.ok(pos && pos.count > 0);
      solidVerts += pos.count;
      for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i);
        assert.ok(Number.isFinite(y), `non-finite Y in ${obj.name}`);
        if (y > maxStructureY) maxStructureY = y;
      }
    }
  });

  assert.ok(tetrapodInstances >= 4000, `expected >= 4000 3D tetrapod instances, got ${tetrapodInstances}`);
  assert.ok(solidVerts >= 60000, `expected rich 3D airport structures/seawalls/jets/trusses, got ${solidVerts} vertices`);
  assert.ok(maxStructureY >= 245, `expected 256m SiS Rinku Gate Tower in airport structures, maxY=${maxStructureY.toFixed(1)}`);
});
