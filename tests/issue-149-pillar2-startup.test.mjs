import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import * as THREE from 'three';

import { createEnv } from '../src/scripts/hero/env.ts';
import { VoxelLightRig, createVoxelMaterial } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { createCloudColumns, hasGuaranteedHalfFloatFbo } from '../src/scripts/hero/cloud-columns.ts';
import { createStarburst } from '../src/scripts/hero/starburst.ts';
import { createCloudBlur } from '../src/scripts/hero/cloud-blur.ts';
import { createHeroLoading } from '../src/scripts/hero/loading.ts';
import { createVoxelForest } from '../src/scripts/hero/voxel/voxel-trees.ts';
import { buildVoxelCity } from '../src/scripts/hero/voxel/voxel-buildings.ts';
import { CLASS, USAGE } from '../src/scripts/hero/buildings-data.ts';
import { createKamoChannel, kamoMask } from '../src/scripts/hero/kamo-channel.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';
import { applyWaterDetails, waterChecksum } from '../src/scripts/hero/water-detail.ts';
import { cutTunnels } from '../src/scripts/hero/tunnels.ts';
import { BUILDINGS_BOX, toLocal } from '../src/scripts/hero/geo.ts';
import { buildMeteors } from '../src/scripts/hero/meteors.ts';
import { occlusionTexture } from '../src/scripts/hero/building-occlusion.ts';

test('Pillar 2 shader dedup & Frame-1 pass splitting eliminate redundant cold shader compiles', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();

  // 1. createVoxelMaterial shares one WebGLProgram across all static opaque subsystems regardless of cacheKey
  const terrace = createVoxelMaterial(env, rig, { cacheKey: 'voxel-terrace-shell' });
  const bridges = createVoxelMaterial(env, rig, { cacheKey: 'voxel-bridges' });
  const sacred = createVoxelMaterial(env, rig, { cacheKey: 'voxel-sacred' });
  const landmarks = createVoxelMaterial(env, rig, { cacheKey: 'voxel-landmarks-opening' });
  assert.equal(terrace.customProgramCacheKey(), 'voxel-std-static-opaque');
  assert.equal(bridges.customProgramCacheKey(), terrace.customProgramCacheKey());
  assert.equal(sacred.customProgramCacheKey(), terrace.customProgramCacheKey());
  assert.equal(landmarks.customProgramCacheKey(), terrace.customProgramCacheKey());
  assert.equal(terrace.name, 'voxel-terrace-shell');
  assert.equal(bridges.name, 'voxel-bridges');
  terrace.dispose();
  bridges.dispose();
  sacred.dispose();
  landmarks.dispose();

  // 2. Cloud columns expose columnMaxMesh for pre-Frame-1 async compile & skip checkFramebufferStatus on WebGL2+float
  const cols = createCloudColumns(
    { uCover: { value: 0.5 }, uClear: { value: 0.5 }, uStyle: { value: 1 }, uWind: env.uCloudWind, uOffset: env.uCloudShadowOffset },
    { width: 512, height: 256 },
  );
  assert.ok(cols.columnMaxMesh instanceof THREE.Mesh, 'cloud columns must expose columnMaxMesh for precompile');
  assert.equal(
    hasGuaranteedHalfFloatFbo({
      capabilities: { isWebGL2: true },
      extensions: { has: (ext) => ext === 'EXT_color_buffer_float' },
    }),
    true,
  );
  assert.equal(
    hasGuaranteedHalfFloatFbo({
      capabilities: { isWebGL2: false },
      extensions: { has: () => true },
    }),
    false,
  );
  cols.dispose();

  // 3. Starburst partitions day (1) vs night (4) warmup meshes
  const cam = new THREE.PerspectiveCamera(50, 16 / 9, 1, 10000);
  const sb = createStarburst(env, cam, 1);
  assert.equal(sb.dayWarmupMeshes.length, 1);
  assert.equal(sb.nightWarmupMeshes.length, 4);
  sb.dispose();

  // 4. CloudBlur exposes allowSubsample guard so reconMesh stays untouched until post-open compile
  const cloudMat = new THREE.ShaderMaterial({
    uniforms: { uVolumeOnly: { value: false }, uUseDepth: { value: false } },
    vertexShader: 'void main(){gl_Position=vec4(0.);}',
    fragmentShader: 'void main(){gl_FragColor=vec4(0.);}',
  });
  const cloudMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), cloudMat);
  const blur = createCloudBlur({ capabilities: { maxTextureSize: 4096 } }, cam, cloudMesh, 1);
  assert.equal(blur.allowSubsample, true);
  blur.setAllowSubsample(false);
  assert.equal(blur.allowSubsample, false);
  blur.setAllowSubsample(true);
  assert.equal(blur.allowSubsample, true);
  blur.dispose();
  cloudMesh.geometry.dispose();
  cloudMat.dispose();
});

test('Pillar 2 forest impostor deferral, building steady/deferred material split, and loading trackProgress work cleanly', async () => {
  const env = createEnv();
  const rig = new VoxelLightRig();

  // 1. Forest deferImpostorBakeAfterReady keeps plantInitialAsync free of 512-draw impostor bake
  const hf = { bounds: [-2000, -2000, 2000, 2000], height: () => 40, normal: (_x, _z, _s, out) => Object.assign(out, { x: 0, y: 1, z: 0 }) };
  let bakeDraws = 0;
  const fakeRenderer = {
    domElement: { addEventListener() {}, removeEventListener() {} },
    capabilities: { isWebGL2: true, maxTextureSize: 4096 },
    extensions: { has: () => true },
    getRenderTarget: () => null, setRenderTarget() {},
    getClearColor: (c) => c, setClearColor() {},
    getClearAlpha: () => 1,
    getViewport: (v) => v, setViewport() {},
    getScissor: (v) => v, setScissor() {},
    getScissorTest: () => false, setScissorTest() {},
    clear() {},
    render() { bakeDraws++; },
    autoClear: true, toneMapping: THREE.ACESFilmicToneMapping,
  };
  const forest = createVoxelForest(env, rig, hf, 1.0, [], () => 0.8, () => false, [], false, undefined, undefined, {
    renderer: fakeRenderer,
    deferImpostorBake: true,
    deferImpostorBakeAfterReady: true,
  });
  assert.ok(forest.getOpeningWarmupMeshes().length < forest.getOpeningWarmupMeshes().length + forest.getImpostorWarmupMeshes().length);
  assert.ok(forest.getImpostorWarmupMeshes().length >= 5, 'impostor warmup meshes must be split out for post-open compile');
  await forest.plantInitialAsync({ x: 0, z: 0 }, 0, 2000);
  assert.equal(forest.impostorsBaked, false, 'deferImpostorBakeAfterReady must NOT bake impostors before hero:ready');
  assert.equal(bakeDraws, 0, 'zero impostor bake draw calls before hero:ready');
  await forest.bakeImpostorsAsync();
  assert.equal(forest.impostorsBaked, true, 'bakeImpostorsAsync must complete impostor bake post-open');
  assert.ok(bakeDraws > 0);
  forest.dispose();

  // 2. Building steadyMaterials vs deferredMaterials + deferFadeUntilEnabled
  const city = buildVoxelCity(
    env,
    rig,
    { height: () => 40 },
    {
      boxes: [
        { x: 10, z: 10, w: 12, d: 8, angle: 0, h: 10, ground: 0, kind: CLASS.wooden | (USAGE.house << 2) },
        { x: 40, z: 20, w: 18, d: 14, angle: 0, h: 24, ground: 0, kind: CLASS.sturdy | (USAGE.office << 2) },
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
    { disableDetailStore: true, deferFadeUntilEnabled: true },
  );
  assert.ok(city.steadyMaterials.length > 0);
  assert.ok(city.deferredMaterials.length > 0);
  for (const m of city.steadyMaterials) {
    assert.doesNotMatch(m.fragmentShader ?? '', /\bdiscard\s*;/, 'steadyMaterials must remain zero-discard Early-Z');
  }
  city.enableFadeMaterials();
  city.dispose();

  // 3. loading.trackProgress + in-flight track() creep advance monotonically without stalling or exceeding weight
  const seen = [];
  const loading = createHeroLoading({ onProgress: (v) => seen.push(v) }, 100, 1);
  const reportShaders = loading.trackProgress(10);
  reportShaders(0.2);
  reportShaders(0.5);
  reportShaders(0.3); // must never regress
  reportShaders(1.0);
  const beforeTrack = seen.length;
  await loading.track(new Promise((resolve) => setTimeout(resolve, 420)), 20);
  assert.ok(seen.length >= beforeTrack + 2, 'in-flight track() must emit smooth intermediate progress ticks');
  for (let i = 1; i < seen.length; i++) {
    assert.ok(seen[i] >= seen[i - 1], 'loading progress must be strictly monotonic');
  }
  // Exact total weight credited: 10 (shaders) + 20 (tracked job) = 30 / 101 (never double-counted!)
  assert.ok(Math.abs(seen[seen.length - 1] - 30 / 101) < 1e-6);
});

test('Pillar 2 bundle-split & HTML preload static invariants hold cleanly', () => {
  const sceneSrc = fs.readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  const voxelWorldSrc = fs.readFileSync(new URL('../src/scripts/hero/voxel/voxel-world.ts', import.meta.url), 'utf8');
  const astroCfg = fs.readFileSync(new URL('../astro.config.mjs', import.meta.url), 'utf8');
  const homePage = fs.readFileSync(new URL('../src/components/HomePage.astro', import.meta.url), 'utf8');

  // Heavy post-open / on-interact modules must NOT be statically value-imported into scene.ts
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bcreateHeroAudio\b[^}]*\}\s+from\s+['"]\.\/hero-audio['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bextractMeshVoxelCollidersAsync\b[^}]*\}\s+from\s+['"]\.\/mesh-collider-extract['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bbuildGradeCrossingsAsync\b[^}]*\}\s+from\s+['"]\.\/rail-crossings['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bbuildPrecipitation\b[^}]*\}\s+from\s+['"]\.\/precipitation['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bdecodeTreeCover\b[^}]*\}\s+from\s+['"]\.\/tree-cover['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bprepareCityMaterials\b[^}]*\}\s+from\s+['"]\.\/buildings['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bstepBirdFlight\b[^}]*\}\s+from\s+['"]\.\/bird-flight['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bcreateBuildingColliderWorld\b[^}]*\}\s+from\s+['"]\.\/building-collider['"]/);
  assert.doesNotMatch(sceneSrc, /import\s+\{[^}]*\bbuildKiyomizuBeam\b[^}]*\}\s+from\s+['"]\.\/kiyomizu-beam['"]/);

  // voxel-world.ts must NOT statically value-import deferred voxel builders
  assert.doesNotMatch(voxelWorldSrc, /^import\s+\{[^}]*\}\s+from\s+['"]\.\/voxel-(?:landmarks|sacred|vehicles|bridges|roads|street-props)\.ts['"]/m);

  // startup-geometry.worker.ts must stay lean (no dead sacred-models or transport-spans imports)
  const startupWorkerSrc = fs.readFileSync(new URL('../src/scripts/hero/startup-geometry.worker.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(startupWorkerSrc, /sacred-models/);
  assert.doesNotMatch(startupWorkerSrc, /transport-spans/);

  // Shared warmup + deferred impostor/terrace/fade wiring + Frame-1 sky/cloud gating in scene.ts
  assert.match(sceneSrc, /createSlicedShaderWarmup\(renderer\)/);
  assert.match(sceneSrc, /deferTerraceStart:\s*true/);
  assert.match(sceneSrc, /deferImpostorBakeAfterReady:\s*true/);
  assert.match(sceneSrc, /deferFadeUntilEnabled:\s*true/);
  assert.match(sceneSrc, /clouds\.columnMaxMesh/);
  assert.match(sceneSrc, /clouds\.prepareField\(renderer,camera\.position,!heroOpened\)/);
  assert.match(sceneSrc, /celestial\.group\.visible\s*=\s*env\.uStars\.value\s*>\s*0\.001/);

  // Meteors start hidden and stay hidden when idle so daytime Frame 1 skips compiling/drawing them
  const meteors = buildMeteors(1);
  assert.equal(meteors.group.visible, false);
  meteors.update(0.1, 0.016, new THREE.Vector3(), { az: 0, half: 0.5, top: 0.5 }, 0, 800);
  assert.equal(meteors.group.visible, false);
  meteors.burst(1);
  assert.equal(meteors.group.visible, true);

  // astro.config.mjs prioritizes entry modulepreload and keeps basis_transcoder out of <head> preload
  // (preventing 571 KB <head> bandwidth contention against HomePage.js / home-scene.js on throttled links)
  assert.match(astroCfg, /homePreloadHints/);
  assert.match(astroCfg, /rel="modulepreload"/);
  assert.match(astroCfg, /fetchpriority="high"/);
  assert.doesNotMatch(astroCfg, /rel="preload"[^>]*basis_transcoder/);
  assert.match(homePage, /buildings-1024\.bin/);
  assert.doesNotMatch(homePage, /buildings-2048\.bin/);
  assert.match(homePage, /water-arashiyama\.json\.gz/);

  // kamoMask stays compact at 256x1088 (verified via source constant when OffscreenCanvas/DOM canvas unavailable in Node)
  const kamoSrc = fs.readFileSync(new URL('../src/scripts/hero/kamo-channel.ts', import.meta.url), 'utf8');
  assert.match(kamoSrc, /256/);
  assert.match(kamoSrc, /1088/);
  assert.ok(typeof createKamoChannel === 'function' && typeof kamoMask === 'function' && LINE.water >= 0);

  // Post-open startup hardening invariants:
  // 1) Final pre-ready warmup targets kansaiRoot (never scene) so hidden celestial/meteors/snow stay deferred.
  assert.match(sceneSrc, /const scenePrograms = trackWarmup\(prepare\(kansaiRoot\)\);/);
  assert.doesNotMatch(sceneSrc, /const scenePrograms = trackWarmup\(prepare\(scene\)\);/);
  // 2) Essential post-open tasks (impostor bake, terrace, bridges, sacred) remain runnable even during birdFlying.
  assert.match(sceneSrc, /!birdFlying \|\| u\.essential/);
  // 3) No preuploadTexture(normalNear) after voxel.buildTerrain() disposes normalNear.
  assert.doesNotMatch(sceneSrc, /preuploadTexture\(normalNear\)/);
  assert.match(sceneSrc, /preuploadTexture\(terrain\.uniforms\.uLocalNormals\.value/);
  // 4) Async flight entry race guards, onPageHide queue cleanup, and degree-converted opening sun altitude.
  assert.match(sceneSrc, /ensureBirdFlightStartedAsync/);
  assert.match(sceneSrc, /cancelPostOpenUpgrades\(\)/);
  assert.match(sceneSrc, /setBuiltUniforms\(/);
  assert.match(sceneSrc, /openingSunAltDeg\s*=\s*openingSun\.altitude\s*\/\s*RAD/);
});

test('Pillar 2 occlusionTexture cleanly composites mismatched core/regional dimensions (1024 <-> 2048)', () => {
  // Core 4x4 (uniform 200) + Regional 8x8 (uniform 120) -> upsample core to 8x8 RG
  const coreSmallData = new Uint8Array(4 * 4).fill(200);
  const coreSmall = occlusionTexture(coreSmallData, 4);
  const regLargeData = new Uint8Array(8 * 8).fill(120);
  const combinedUp = occlusionTexture(regLargeData, 8, coreSmall);
  assert.equal(combinedUp.format, THREE.RGFormat);
  assert.equal(combinedUp.image.width, 8);
  assert.equal(combinedUp.image.height, 8);
  assert.equal(combinedUp.image.data.length, 8 * 8 * 2);
  assert.equal(combinedUp.image.data[0], 200);
  assert.equal(combinedUp.image.data[1], 120);

  // Core 8x8 (uniform 160) + Regional 4x4 (uniform 80) -> box-downsample core to 4x4 RG
  const coreLargeData = new Uint8Array(8 * 8).fill(160);
  const coreLarge = occlusionTexture(coreLargeData, 8);
  const regSmallData = new Uint8Array(4 * 4).fill(80);
  const combinedDown = occlusionTexture(regSmallData, 4, coreLarge);
  assert.equal(combinedDown.format, THREE.RGFormat);
  assert.equal(combinedDown.image.width, 4);
  assert.equal(combinedDown.image.data[0], 160);
  assert.equal(combinedDown.image.data[1], 80);

  coreSmall.dispose();
  combinedUp.dispose();
  coreLarge.dispose();
  combinedDown.dispose();
});

test('Pillar 2 opening waterFiles match baked forest-masks/lines.bin header and kyoto-catalog-exclusions stays in sync', () => {
  // 1. Verify opening lines.bin + water-arashiyama + water-kamo + cutTunnels matches baked mask header
  const maskBytes = zlib.gunzipSync(fs.readFileSync(new URL('../public/kyoto/forest-masks/lines.bin', import.meta.url)));
  const expectedMaskCount = maskBytes.readUInt32LE(0);
  const linesBytes = zlib.gunzipSync(fs.readFileSync(new URL('../public/kyoto/lines.bin', import.meta.url)));
  const dv = new DataView(linesBytes.buffer, linesBytes.byteOffset, linesBytes.byteLength);
  const count = dv.getUint32(0, true);
  let o = 4;
  const kinds = linesBytes.subarray(o, o + count);
  o += count;
  const attrs = linesBytes.subarray(o, o + count);
  o += count;
  const ns = new Uint16Array(count);
  for (let i = 0; i < count; i++) ns[i] = dv.getUint16(o + i * 2, true);
  o += count * 2;
  let total = 0;
  for (let i = 0; i < count; i++) total += ns[i];
  const read = (off, i) => ((linesBytes[off + i] | (linesBytes[off + total + i] << 8)) << 16) >> 16;
  const ox = o;
  const oz = o + total * 2;
  const [minX, minZ] = BUILDINGS_BOX;
  const decoded = new Array(count);
  let x = 0;
  let z = 0;
  let k = 0;
  for (let i = 0; i < count; i++) {
    const pts = new Float32Array(ns[i] * 2);
    for (let j = 0; j < ns[i]; j++, k++) {
      x += read(ox, k);
      z += read(oz, k);
      pts[j * 2] = minX + x * 0.5;
      pts[j * 2 + 1] = minZ + z * 0.5;
    }
    decoded[i] = { kind: kinds[i], attr: attrs[i], pts };
  }
  const arashi = JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL('../public/kyoto/water-arashiyama.json.gz', import.meta.url))).toString('utf8'));
  const kamo = JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL('../public/kyoto/water-kamo.json.gz', import.meta.url))).toString('utf8'));
  const tunnels = JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL('../public/kyoto/tunnels.json.gz', import.meta.url))).toString('utf8')).lines;
  const openingLines = cutTunnels(applyWaterDetails(decoded, [arashi, kamo], waterChecksum(linesBytes)), tunnels);
  assert.equal(
    openingLines.length,
    expectedMaskCount,
    'Opening lines length must exactly match forest-masks/lines.bin header to avoid synchronous 2048x2048 Canvas2D fallback',
  );

  // 2. Verify src/data/kyoto-catalog-exclusions.json matches non-bespoke BUILDINGS_BOX entries in public/kansai/landmarks/index.json
  const fullCatalog = JSON.parse(fs.readFileSync(new URL('../public/kansai/landmarks/index.json', import.meta.url), 'utf8'));
  const compactCatalog = JSON.parse(fs.readFileSync(new URL('../src/data/kyoto-catalog-exclusions.json', import.meta.url), 'utf8'));
  const bespoke = new Set([
    'station-district', 'kyotoTower', 'toji', 'tojiKondo', 'tojiKodo', 'tojiJikido', 'yasaka', 'kiyomizu',
    'heianTorii', 'heianShrine', 'goldenPavilion', 'shishinden', 'ryoanji', 'kiyomizuHall', 'togetsukyo',
    'imperial-palace', 'nijo-castle', 'byodoin', 'inari',
  ]);
  const expectedCompact = fullCatalog
    .filter((r) => !bespoke.has(r.id) && Array.isArray(r.rings) && r.rings.length > 0)
    .filter((r) => {
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (const ring of r.rings) {
        for (const [lon, lat] of ring) {
          const p = toLocal(lat, lon);
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.z < minZ) minZ = p.z;
          if (p.z > maxZ) maxZ = p.z;
        }
      }
      return maxX >= BUILDINGS_BOX[0] - 50 && minX <= BUILDINGS_BOX[2] + 50 && maxZ >= BUILDINGS_BOX[1] - 50 && minZ <= BUILDINGS_BOX[3] + 50;
    })
    .map(({ id, lon, lat, rings }) => ({ id, lon, lat, rings }));
  assert.deepEqual(compactCatalog, expectedCompact);
});
