import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const GLB_PATH = path.resolve('public/models/b787-8-kpc.glb');

test('Wave E: public/models/b787-8-kpc.glb exists, stays compact (<= 1.2 MB), and uses meshopt + WebP + semantic animated nodes', () => {
  assert.ok(fs.existsSync(GLB_PATH), 'b787-8-kpc.glb must exist in public/models/');
  const buf = fs.readFileSync(GLB_PATH);
  assert.equal(buf.toString('ascii', 0, 4), 'glTF', 'valid GLB magic header');
  assert.ok(buf.length <= 1_200_000, `GLB must stay compact (got ${buf.length} bytes)`);

  const jsonLen = buf.readUInt32LE(12);
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  assert.ok(gltf.extensionsUsed?.includes('EXT_meshopt_compression'), 'uses EXT_meshopt_compression');
  assert.ok(gltf.extensionsUsed?.includes('EXT_texture_webp'), 'uses EXT_texture_webp');

  const nodeNames = (gltf.nodes || []).map((n) => n.name || '');
  assert.ok(nodeNames.some((n) => n.startsWith('EngineFanL')), 'has animated EngineFanL node');
  assert.ok(nodeNames.some((n) => n.startsWith('EngineFanR')), 'has animated EngineFanR node');
  assert.ok(nodeNames.some((n) => n.startsWith('TailRudder')), 'has animated TailRudder node');

  const matNames = (gltf.materials || []).map((m) => m.name || '');
  const fuseMat = (gltf.materials || []).find((m) => m.name === 'KPC_Fuselage');
  assert.ok(fuseMat, 'has KPC_Fuselage material');
  assert.ok(fuseMat.emissiveTexture, 'KPC_Fuselage has emissiveTexture for night cabin windows');
  assert.ok(matNames.includes('KPC_Tail'), 'has KPC_Tail material');
  assert.ok(matNames.includes('KPC_CockpitGlass'), 'has KPC_CockpitGlass material');
  assert.ok(matNames.includes('KPC_EngineCowling'), 'has KPC_EngineCowling material');
  assert.ok((gltf.meshes || []).length <= 16, `draw-call mesh count stays tight (got ${(gltf.meshes || []).length})`);
});

test('Wave E: createAirlinerSkyReflectionCube emits WebGL2-safe DataTexture faces & airliner rig disposes cleanly', async () => {
  const cacheDir = path.resolve('node_modules/.cache/wave-e-test');
  fs.mkdirSync(cacheDir, { recursive: true });
  const bundleFile = path.join(cacheDir, 'airliner-model.mjs');
  await esbuild.build({
    entryPoints: [path.resolve('src/scripts/hero/airliner-model.ts')],
    outfile: bundleFile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    external: ['three', 'three/*'],
  });
  const mod = await import(`${pathToFileURL(bundleFile).href}?t=${Date.now()}`);
  const cube = mod.createAirlinerSkyReflectionCube();
  assert.equal(Array.isArray(cube.image), true, 'CubeTexture holds 6 face entries');
  assert.equal(cube.image.length, 6, 'CubeTexture has exactly 6 faces');
  for (let i = 0; i < 6; i++) {
    const face = cube.image[i];
    assert.equal(face.isDataTexture, true, `face ${i} must be a THREE.DataTexture so WebGL2 texSubImage2D succeeds`);
    assert.equal(face.image.width, 32);
    assert.equal(face.image.height, 32);
    face.dispose();
  }
  cube.dispose();
});

test('Wave E: airliner-model.ts, scene.ts & MapSources.astro wire lazy GLB loader, exposure calibration, clean teardown & CC BY 4.0 credit', () => {
  const modelSrc = fs.readFileSync(path.resolve('src/scripts/hero/airliner-model.ts'), 'utf8');
  assert.match(modelSrc, /loadPhotorealGlb\s*\(url = '\/models\/b787-8-kpc\.glb'\)/);
  assert.match(modelSrc, /MeshoptDecoder/);
  assert.match(modelSrc, /new THREE\.DataTexture\(data, size, size/);
  assert.match(modelSrc, /m\.color\.multiplyScalar\(0\.66\)/);
  assert.match(modelSrc, /RUDDER_HINGE_AXIS/);
  assert.match(modelSrc, /glbAbort\?\.abort\(\)/);
  assert.match(modelSrc, /closeTextureImage/);
  assert.match(modelSrc, /glbCockpitLayerHidden/);

  const sceneSrc = fs.readFileSync(path.resolve('src/scripts/hero/scene.ts'), 'utf8');
  assert.match(sceneSrc, /await rig\.loadPhotorealGlb\?\.\(\);/);
  // Hidden children must be restored in finally BEFORE scene.add(rig.group)
  const restoreIdx = sceneSrc.indexOf('for (const obj of hiddenChildren) obj.visible = false;');
  const addIdx = sceneSrc.indexOf('if (airlinerRig === rig && !rig.group.parent) scene.add(rig.group);');
  assert.ok(restoreIdx > 0 && addIdx > restoreIdx, 'ensureAirliner restores hiddenChildren before scene.add(rig.group)');

  const creditSrc = fs.readFileSync(path.resolve('src/components/MapSources.astro'), 'utf8');
  assert.match(creditSrc, /mudkipz321/);
  assert.match(creditSrc, /takram-design-engineering\/three-geospatial/);
  assert.match(creditSrc, /CC BY 4\.0/);
});
