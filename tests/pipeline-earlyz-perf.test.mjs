import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';

import { createEnv, EMPTY_PLANAR_TEX } from '../src/scripts/hero/env.ts';
import { createStarburst } from '../src/scripts/hero/starburst.ts';
import { SHADOW_LAYER, createSunShadow } from '../src/scripts/hero/shadow.ts';
import {
  REFLECTION_SITES,
  createWaterReflection,
  isReflectionSiteInFrustum,
  pickReflectionSite,
} from '../src/scripts/hero/water-reflection.ts';

function loadBundledModules(contents) {
  const compiled = buildSync({
    stdin: { resolveDir: process.cwd(), contents },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', compiled)(
    (id) => (id === 'three' ? THREE : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports;
}

test('sky.ts uses late-opaque Early-Z at NDC z=1.0 with LessEqualDepth and renderOrder=50', () => {
  const { buildSkyDome, buildCelestial } = loadBundledModules(`
    export { buildSkyDome, buildCelestial } from './src/scripts/hero/sky.ts';
  `);
  const env = createEnv();
  const dome = buildSkyDome(env);
  const cel = buildCelestial(env, 1);

  assert.equal(dome.mesh.renderOrder, 50, 'sky dome draws late in opaque queue so Early-Z rejects occluded sky pixels');
  assert.equal(dome.mesh.material.transparent, false, 'sky dome stays in opaque queue before transparent celestial/clouds');
  assert.equal(dome.mesh.material.depthTest, true);
  assert.equal(dome.mesh.material.depthFunc, THREE.LessEqualDepth);
  assert.equal(dome.mesh.material.depthWrite, false, 'sky pixels keep depth=1.0 for clouds/sun-rays/starburst depth checks');
  assert.match(
    dome.mesh.material.vertexShader,
    /vec4\s+clip\s*=\s*projectionMatrix\s*\*\s*viewMatrix\s*\*\s*wp;\s*gl_Position\s*=\s*clip\.xyww;/,
    'sky dome projects to exact NDC z=1.0 via clip.xyww',
  );
  assert.ok(cel.group.children.every((c) => c.material.transparent === true), 'celestial stays transparent after opaque sky');

  dome.mesh.geometry.dispose();
  dome.mesh.material.dispose();
  for (const c of cel.group.children) {
    c.geometry.dispose();
    c.material.dispose();
  }
});

test('water.ts strips roadAt/discard via WATER_ROAD_CUT for non-roadCut surfaces, splits cache keys, and bumps seta-river renderOrder', async (t) => {
  const { waterMaterial, biwaSurface, osakaWaterSurface } = loadBundledModules(`
    export { waterMaterial, biwaSurface, osakaWaterSurface } from './src/scripts/hero/water.ts';
  `);
  const env = createEnv();
  const roads = {
    uRoads: { value: null },
    uRoadBox: { value: new THREE.Vector4() },
    uRoadsOn: { value: 0 },
    uRegionRoads: { value: null },
    uRegionRoadBox: { value: new THREE.Vector4() },
    uRegionRoadsOn: { value: 0 },
  };

  const roadCutMat = waterMaterial(env, roads, 30, false);
  const solidMat = waterMaterial(env, roads, 0.35, true, { roadCut: false, horizonFade: true });

  assert.equal(roadCutMat.defines.WATER_ROAD_CUT, 1);
  assert.equal(roadCutMat.customProgramCacheKey(), 'water-road-cut');
  assert.equal(solidMat.defines.WATER_ROAD_CUT, undefined);
  assert.equal(solidMat.customProgramCacheKey(), 'water-solid');
  assert.equal(solidMat.uniforms.uRoadCut.value, 0);

  // Strip #ifdef WATER_ROAD_CUT ... #endif blocks (simulating GLSL preprocessing when WATER_ROAD_CUT is undefined)
  const preprocessedSolid = solidMat.fragmentShader.replace(/#ifdef\s+WATER_ROAD_CUT[\s\S]*?#endif/g, '');
  assert.doesNotMatch(preprocessedSolid, /\bdiscard\b/, 'solid water shader has zero discard after preprocessing');
  assert.doesNotMatch(preprocessedSolid, /\broadAt\s*\(/, 'solid water shader drops roadAt() texture fetch');
  assert.doesNotMatch(preprocessedSolid, /\buRoads\b/, 'solid water shader drops uRoads sampler2DArray declaration');

  roadCutMat.dispose();
  solidMat.dispose();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (p) => new Response(await readFile(new URL('../public' + p, import.meta.url)));
  t.after(() => { globalThis.fetch = originalFetch; });

  const biwa = await biwaSurface(env, roads);
  const lakeBiwa = biwa.getObjectByName('lake-biwa');
  const setaRiver = biwa.getObjectByName('seta-river');
  const lakeYogo = biwa.getObjectByName('lake-yogo');
  assert.ok(lakeBiwa && setaRiver && lakeYogo);
  assert.equal(setaRiver.renderOrder, 15, 'seta-river renders after base voxel-terrain (12) and before sky (50)');
  for (const m of [lakeBiwa, setaRiver, lakeYogo]) {
    assert.equal(m.material.defines.WATER_ROAD_CUT, undefined, `${m.name} omits WATER_ROAD_CUT`);
    assert.equal(m.material.customProgramCacheKey(), 'water-solid', `${m.name} uses water-solid cache key`);
    m.geometry.dispose();
    m.material.dispose();
  }

  const osaka = await osakaWaterSurface(env, roads);
  for (const m of osaka.children) {
    assert.equal(m.material.defines.WATER_ROAD_CUT, undefined, `${m.name} omits WATER_ROAD_CUT`);
    assert.equal(m.material.defines.WATER_TIDAL_SEA, 1, `${m.name} enables WATER_TIDAL_SEA`);
    assert.equal(m.material.customProgramCacheKey(), 'water-tidal-sea', `${m.name} uses water-tidal-sea cache key`);
    m.geometry.dispose();
    m.material.dispose();
  }
});

test('aircraft.ts collapses hidden instances in vertex shader with zero fragment discard', () => {
  const { buildAircraft } = loadBundledModules(`
    export { buildAircraft } from './src/scripts/hero/aircraft.ts';
  `);
  const env = createEnv();
  const built = buildAircraft(env, () => 40);
  const airliner = built.mesh.getObjectByName('kansai-airliners');
  const heli = built.mesh.getObjectByName('kansai-helicopters');
  assert.ok(airliner && heli);

  for (const mesh of [airliner, heli]) {
    const mat = mesh.material;
    assert.match(mat.vertexShader, /if\s*\(\s*iOpacity\s*<\s*0\.02\s*\)/, 'vertex shader gates hidden instances');
    assert.match(mat.vertexShader, /gl_Position\s*=\s*vec4\(\s*2\.\s*,\s*2\.\s*,\s*2\.\s*,\s*1\.\s*\)/, 'vertex shader clip-collapses hidden instances');
    assert.doesNotMatch(mat.fragmentShader, /\bdiscard\b/, 'aircraft fragment shader contains zero discard');
  }
  for (const c of built.mesh.children) {
    c.geometry.dispose();
    c.material.dispose();
  }
});

test('south-overview.ts uses pure zero-discard steady material for kyoto-horizon and promotes settled tiled overviews', async () => {
  const { overviewBatch, buildSouthOverview, buildTiledOverview } = loadBundledModules(`
    export { overviewBatch, buildSouthOverview, buildTiledOverview } from './src/scripts/hero/south-overview.ts';
  `);
  const env = createEnv();
  env.uTime.value = 10.0;

  // 1. kyoto-horizon path (overviewBatch / buildSouthOverview): zero-discard steady material from creation
  const horizonBatch = overviewBatch(env, 0);
  assert.equal(horizonBatch.mesh.material.customProgramCacheKey(), 'south-overview-steady');
  assert.doesNotMatch(horizonBatch.mesh.material.fragmentShader, /\bdiscard\b/);
  assert.doesNotMatch(horizonBatch.mesh.material.fragmentShader, /overviewBayer4/);
  horizonBatch.mesh.geometry.dispose();
  horizonBatch.mesh.material.dispose();

  const southSingle = await buildSouthOverview(env, [[100, 100, 20, 15, 12, 0, 0]], () => 10);
  assert.equal(southSingle.mesh.material.customProgramCacheKey(), 'south-overview-steady');
  assert.doesNotMatch(southSingle.mesh.material.fragmentShader, /\bdiscard\b/);
  southSingle.mesh.geometry.dispose();
  southSingle.mesh.material.dispose();

  // 2. Prefecture tiled overview: starts on fadeMat, swaps to zero-discard steadyMat after 0.45 s fade completes
  const tiled = await buildTiledOverview(
    env,
    [
      [100, 100, 20, 15, 12, 0, 0],       // tile A around (100, 100)
      [14000, 14000, 20, 15, 12, 0, 0],   // tile B around (14000, 14000)
      [25000, 25000, 20, 15, 12, 0, 0],   // tile C around (25000, 25000)
    ],
    () => 10,
    6000,
  );
  const [tileA, tileB, tileC] = tiled.mesh.children;
  assert.equal(tileA.material.customProgramCacheKey(), 'south-overview-fade');
  assert.equal(tileA.material, tileB.material);

  // Trigger 0.45 s fade-in at t = 10.0
  tiled.setFadeStart(10.0);
  env.uTime.value = 10.2;
  tileA.onAfterRender();
  assert.equal(tileA.material.customProgramCacheKey(), 'south-overview-fade', 'remains on fadeMat mid-fade');

  // After 0.45 s fade completes, all non-overlapping tiles swap to zero-discard steadyMat
  env.uTime.value = 10.46;
  tileA.onAfterRender();
  for (const tile of [tileA, tileB, tileC]) {
    assert.equal(tile.material.customProgramCacheKey(), 'south-overview-steady');
    assert.doesNotMatch(tile.material.fragmentShader, /\bdiscard\b/);
  }

  // Partial detailBox: fully contained tile hidden, partially overlapping tile uses fadeMat, disjoint tile stays steadyMat
  tiled.setDetailBox([-50, -50, 200, 200]); // fully contains tileA [90..110], disjoint from B and C
  assert.equal(tileA.visible, false);
  assert.equal(tileB.visible, true);
  assert.equal(tileB.material.customProgramCacheKey(), 'south-overview-steady');

  tiled.setDetailBox([13995, 13995, 15000, 15000]); // partially overlaps tileB [13990..14010], disjoint from A & C
  assert.equal(tileA.visible, true);
  assert.equal(tileA.material.customProgramCacheKey(), 'south-overview-steady');
  assert.equal(tileB.visible, true);
  assert.equal(tileB.material.customProgramCacheKey(), 'south-overview-fade');
  assert.equal(tileC.material.customProgramCacheKey(), 'south-overview-steady');

  tiled.setDetailBox(null);
  assert.equal(tileB.material.customProgramCacheKey(), 'south-overview-steady');

  // Un-faded tiled overview (e.g. osaka-towers-overview) promotes to steadyMat right after frame 0
  const towers = await buildTiledOverview(env, [[500, 500, 40, 40, 120, 0, 0]], () => 5, 6000);
  assert.equal(towers.mesh.children[0].material.customProgramCacheKey(), 'south-overview-fade');
  towers.mesh.children[0].onAfterRender();
  assert.equal(towers.mesh.children[0].material.customProgramCacheKey(), 'south-overview-steady');

  for (const g of [tiled.mesh, towers.mesh]) {
    for (const c of g.children) {
      c.geometry.dispose();
      c.material.dispose();
    }
  }
});

test('starburst.ts skips all Kawase passes in pure daytime, skips composite off-sun, and restores clean night transition', () => {
  const env = createEnv();
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 1, 100000);
  cam.position.set(0, 100, 0);
  cam.lookAt(0, 100, -1000); // looking -Z
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  const sb = createStarburst(env, cam, 1);
  const readBuffer = new THREE.WebGLRenderTarget(1280, 720);
  const writeBuffer = new THREE.WebGLRenderTarget(1280, 720);

  let currentTarget = null;
  let clearColor = new THREE.Color();
  let clearAlpha = 1;
  const renderedKeys = [];
  let clearCount = 0;
  let setTargetCount = 0;

  const renderer = {
    autoClear: true,
    getRenderTarget: () => currentTarget,
    setRenderTarget(rt) { currentTarget = rt; setTargetCount++; },
    getClearColor: (out) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor(c, a = 1) { clearColor.set(c); clearAlpha = a; },
    clear() { clearCount++; },
    render(obj) {
      const mat = obj.material;
      renderedKeys.push(typeof mat?.customProgramCacheKey === 'function' ? mat.customProgramCacheKey() : 'unknown');
    },
  };
  const resetCounters = () => {
    renderedKeys.length = 0;
    clearCount = 0;
    setTargetCount = 0;
  };

  // 1. Pure daytime looking AWAY from sun (+Z behind camera)
  env.uCity.value = 0;
  env.uStars.value = 0;
  env.uSunDir.value.set(0, 0.5, 1).normalize();

  // Frame 1 entering daytime: clears accumTarget once, 0 shader draws in extract & composite
  sb.extractPass.render(renderer, writeBuffer, readBuffer, 0.016);
  sb.compositePass.render(renderer, writeBuffer, readBuffer);
  assert.equal(clearCount, 1, 'clears accumTarget once on transition into pure daytime');
  assert.deepEqual(renderedKeys, [], '0 shader draws when daytime & off-sun');

  // Frame 2 staying in daytime off-sun: 0 target binds, 0 clears, 0 draws!
  resetCounters();
  sb.extractPass.render(renderer, writeBuffer, readBuffer, 0.016);
  sb.compositePass.render(renderer, writeBuffer, readBuffer);
  assert.equal(setTargetCount, 0, 'subsequent daytime off-sun frame binds zero render targets');
  assert.equal(clearCount, 0, 'subsequent daytime off-sun frame clears zero render targets');
  assert.deepEqual(renderedKeys, [], 'subsequent daytime off-sun frame runs zero starburst passes');

  // 2. Pure daytime looking AT sun (-Z in front of camera)
  resetCounters();
  env.uSunDir.value.set(0, 0.3, -1).normalize();
  sb.extractPass.render(renderer, writeBuffer, readBuffer, 0.016);
  sb.compositePass.render(renderer, writeBuffer, readBuffer);
  assert.deepEqual(renderedKeys, ['starburst-sun-probe', 'starburst-composite'], 'daytime facing sun runs only 1x1 probe + composite');
  assert.equal(clearCount, 1, 'only clears sunVisTarget (accumTarget already cleared for daytime)');

  // 3. Transition to night (uCity > 0.01 || uStars > 0.01): full pipeline resumes cleanly with historyValid=false on first frame
  resetCounters();
  env.uCity.value = 0.8;
  env.uStars.value = 0.9;
  env.uSunDir.value.set(0, -0.4, -1).normalize();
  sb.extractPass.render(renderer, writeBuffer, readBuffer, 0.016);
  sb.compositePass.render(renderer, writeBuffer, readBuffer);
  assert.ok(renderedKeys.includes('starburst-extract'), 'night runs extract pass');
  assert.ok(renderedKeys.includes('starburst-persist'), 'night runs persistence pass');
  assert.ok(renderedKeys.includes('starburst-streak'), 'night runs Kawase streak passes');
  assert.ok(renderedKeys.includes('starburst-accum'), 'night runs accum passes');
  assert.ok(renderedKeys.includes('starburst-composite'), 'night runs composite pass');
  assert.equal(renderedKeys.includes('starburst-sun-probe'), false, 'night skips sun probe when sun below horizon');
  assert.equal(sb.warmupMeshes[2].material.uniforms.uHistoryValid.value, false, 'first night frame after daytime resets persistence history cleanly');

  // Second night frame has historyValid=true
  resetCounters();
  sb.extractPass.render(renderer, writeBuffer, readBuffer, 0.016);
  assert.equal(sb.warmupMeshes[2].material.uniforms.uHistoryValid.value, true, 'subsequent night frame reuses temporal history');

  // 4. Transition back to pure daytime: clears accumTarget once again
  resetCounters();
  env.uCity.value = 0;
  env.uStars.value = 0;
  env.uSunDir.value.set(0, 0.5, 1).normalize();
  sb.extractPass.render(renderer, writeBuffer, readBuffer, 0.016);
  sb.compositePass.render(renderer, writeBuffer, readBuffer);
  assert.equal(clearCount, 1, 're-entering daytime from night clears stale accumTarget once');
  assert.deepEqual(renderedKeys, []);

  readBuffer.dispose();
  writeBuffer.dispose();
  sb.dispose();
});

test('shadow.ts assigns FrontSide BasicDepthPacking to closed casters and DoubleSide only to DoubleSide materials', async () => {
  const scene = new THREE.Scene();
  const closedMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ side: THREE.FrontSide }));
  closedMesh.layers.enable(SHADOW_LAYER);
  const sheetMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
  sheetMesh.layers.enable(SHADOW_LAYER);
  const multiMatMesh = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    [new THREE.MeshBasicMaterial({ side: THREE.FrontSide }), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })],
  );
  multiMatMesh.layers.enable(SHADOW_LAYER);
  const customDepth = new THREE.ShaderMaterial();
  const customMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  customMesh.layers.enable(SHADOW_LAYER);
  customMesh.userData.depthMaterial = customDepth;
  scene.add(closedMesh, sheetMesh, multiMatMesh, customMesh);

  let renderedMats = {};
  const preparedMats = [];
  const renderer = {
    extensions: { has: (name) => name === 'KHR_parallel_shader_compile' },
    getRenderTarget: () => null,
    setRenderTarget() {},
    clear() {},
    domElement: new EventTarget(),
    getContext: () => ({ NONE: 0, drawBuffers() {} }),
    render() {
      renderedMats = {
        closed: closedMesh.material,
        sheet: sheetMesh.material,
        multi: multiMatMesh.material,
        custom: customMesh.material,
      };
    },
    compileAsync(obj) {
      obj.traverse((o) => { if (o.isMesh) preparedMats.push(o.material); });
      return Promise.resolve();
    },
  };
  const env = {
    uShadowMap: {}, uShadowOn: {}, uShadowTexel: { value: new THREE.Vector2() },
    uShadowMatrix: { value: new THREE.Matrix4() }, uShadowBias: {}, uShadowWorld: {},
  };
  const shadow = createSunShadow(renderer, scene, env, 128);
  await shadow.prepare(scene);
  assert.ok(preparedMats.some((m) => m.side === THREE.FrontSide && m.depthPacking === THREE.BasicDepthPacking));
  assert.ok(preparedMats.some((m) => m.side === THREE.DoubleSide && m.depthPacking === THREE.BasicDepthPacking));
  assert.ok(preparedMats.includes(customDepth));

  shadow.update(new THREE.Vector3(0.4, 0.7, 0.5).normalize(), 1);
  assert.equal(renderedMats.closed.side, THREE.FrontSide);
  assert.equal(renderedMats.closed.depthPacking, THREE.BasicDepthPacking);
  assert.equal(renderedMats.sheet.side, THREE.DoubleSide);
  assert.equal(renderedMats.sheet.depthPacking, THREE.BasicDepthPacking);
  assert.equal(renderedMats.multi.side, THREE.DoubleSide, 'multi-material mesh with any DoubleSide slot keeps DoubleSide');
  assert.equal(renderedMats.custom, customDepth);
});

test('water-reflection.ts frustum-culls Kamo River and regional lakes when camera looks away', () => {
  const env = createEnv();
  env.uSunDir.value.set(0.3, 0.5, 0.8).normalize();
  const scene = new THREE.Scene();
  const sky = new THREE.Object3D();
  const celestial = new THREE.Object3D();
  let renderCalls = 0;
  let currentTarget = null;
  const renderer = {
    shadowMap: { enabled: true },
    autoClear: true,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (rt) => { currentTarget = rt; },
    render: () => { renderCalls++; },
  };

  const kamoSite = REFLECTION_SITES.find((s) => s.id === 'kamo');
  const biwaSouth = REFLECTION_SITES.find((s) => s.id === 'biwaSouth');
  const yogoSite = REFLECTION_SITES.find((s) => s.id === 'yogo');
  const osakaBay = REFLECTION_SITES.find((s) => s.id === 'osakaBay');
  assert.ok(kamoSite && biwaSouth && yogoSite && osakaBay);

  // Downtown Kyoto camera (x=250, y=120, z=0) is 650 m from kamo (radius 900 m)
  const cam = new THREE.PerspectiveCamera(45, 16 / 9, 20, 150000);
  cam.position.set(250, 120, 0);
  cam.lookAt(-1500, 80, 0); // Looking WEST toward Arashiyama/KUAS — Kamo River (x=450..1650) is behind camera!
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  assert.equal(pickReflectionSite(cam.position, -0.02)?.site.id, 'kamo', 'distance check alone matches kamo in downtown Kyoto');
  assert.equal(isReflectionSiteInFrustum(cam, kamoSite), false, 'Kamo AABB is outside frustum when looking west');

  const refl = createWaterReflection(renderer, scene, env, 1.0, sky, celestial);
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 0, 'skips expensive 2nd scene render when Kamo River is behind camera');
  assert.equal(env.uPlanarMix.value, 0);
  assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX);

  // Turn camera EAST toward Kamo River (x=1000, y=42, z=0)
  cam.lookAt(1000, 42, 0);
  cam.updateMatrixWorld(true);
  assert.equal(isReflectionSiteInFrustum(cam, kamoSite), true, 'Kamo AABB enters frustum when looking east');
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 1, 'renders planar reflection immediately once Kamo enters frustum');
  assert.ok(env.uPlanarMix.value > 0.3);

  // Turn back WEST away from Kamo River
  cam.lookAt(-1500, 80, 0);
  cam.updateMatrixWorld(true);
  refl.update(cam, 1280, 720, 1, () => 40, true, false);
  assert.equal(renderCalls, 1, 'immediately stops rendering when Kamo leaves frustum');
  assert.equal(env.uPlanarMix.value, 0);
  assert.equal(env.uPlanarTex.value, EMPTY_PLANAR_TEX);

  // Verify Biwa, Yogo, and Osaka Bay AABB frustum checks distinguish facing vs looking away
  cam.position.set(8500, 180, -3200); // West of Lake Biwa South Basin
  cam.lookAt(4000, 120, -3200);       // Looking west toward Kyoto
  assert.equal(isReflectionSiteInFrustum(cam, biwaSouth), false);
  cam.lookAt(15000, 85, -3200);       // Looking east toward Lake Biwa
  assert.equal(isReflectionSiteInFrustum(cam, biwaSouth), true);

  cam.position.set(38000, 220, -57800); // West of Lake Yogo
  cam.lookAt(35000, 180, -57800);       // Looking away west
  assert.equal(isReflectionSiteInFrustum(cam, yogoSite), false);
  cam.lookAt(39620, 132.8, -57800);     // Looking east at Lake Yogo
  assert.equal(isReflectionSiteInFrustum(cam, yogoSite), true);

  cam.position.set(-7000, 180, 37500);  // East of Osaka Bay & tidal rivers
  cam.lookAt(0, 140, 37500);            // Looking east toward Ikoma/Nara
  assert.equal(isReflectionSiteInFrustum(cam, osakaBay), false);
  cam.lookAt(-24500, 0.4, 37500);       // Looking west toward Osaka Bay
  assert.equal(isReflectionSiteInFrustum(cam, osakaBay), true);
});
