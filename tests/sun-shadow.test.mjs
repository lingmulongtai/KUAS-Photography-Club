import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BasicDepthPacking, BoxGeometry, DoubleSide, FrontSide, Group, Matrix4, Mesh, MeshBasicMaterial, Scene, UnsignedByteType, Vector2, Vector3} from 'three';
import {SHADOW_LAYER, createSunShadow} from '../src/scripts/hero/shadow.ts';

test('scrubbing across twilight keeps direct sunlight paired with a current shadow map', t => {
  let now = 0, draws = 0;
  let lastCam = null, lastDoubleSide = null, lastClosedSide = null, lastClosedPacking = null, shadowTarget = null;
  t.mock.method(performance, 'now', () => now);
  const scene = new Scene();
  const terrain = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({side: DoubleSide}));
  terrain.layers.enable(SHADOW_LAYER);
  const closedMesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({side: FrontSide}));
  closedMesh.layers.enable(SHADOW_LAYER);
  scene.add(terrain, closedMesh);
  const renderer = {
    getRenderTarget: () => null, setRenderTarget(value) { if (value) shadowTarget = value; }, clear() {},
    domElement: new EventTarget(),
    getContext: () => ({NONE: 0, drawBuffers: buffers => assert.deepEqual(buffers, [0])}),
    render(_s, cam) {
      draws++;
      lastCam = cam.position.clone();
      lastDoubleSide = terrain.material.side;
      lastClosedSide = closedMesh.material.side;
      lastClosedPacking = closedMesh.material.depthPacking;
    },
  };
  const env = {
    uShadowMap: {}, uShadowOn: {}, uShadowTexel: {value:new Vector2()},
    uShadowMatrix: {value:new Matrix4()}, uShadowBias: {}, uShadowWorld: {},
  };
  const shadow = createSunShadow(renderer, scene, env, 64);
  const direction = degrees => new Vector3(Math.cos(degrees * Math.PI / 180), Math.sin(degrees * Math.PI / 180), 0);
  const update = (degrees, light) => { now += 16; shadow.update(direction(degrees), light); };
  update(-3, 0);
  assert.equal(shadowTarget.width, 1);
  assert.equal(draws, 0);
  update(-.8, .01);
  assert.equal(env.uShadowOn.value, 1);
  assert.equal(draws, 1, 'the first light already casts shadows');
  assert.equal(shadowTarget.width, 64);
  assert.equal(lastDoubleSide, DoubleSide, 'double-sided caster keeps DoubleSide fallback shadow pass');
  assert.equal(lastClosedSide, FrontSide, 'closed FrontSide caster uses FrontSide fallback shadow pass to halve triangles');
  assert.equal(lastClosedPacking, BasicDepthPacking, 'fallback depth pass uses BasicDepthPacking with drawBuffers NONE');
  assert.ok(lastCam.y > 225, 'sub-horizon twilight clamps the shadow camera above the horizon plane');
  const grazingBias = env.uShadowBias.value;
  update(-.6, .02);
  assert.equal(draws, 1, 'small steps still use the recent shadow map');
  update(5, 1);
  assert.equal(draws, 2, 'a large scrub cannot reuse the old direction');
  update(-3, 0);
  assert.equal(env.uShadowOn.value, 0);
  assert.equal(draws, 2);
  update(45, 1);
  assert.equal(draws, 3, 'returning from darkness refreshes even inside the throttle interval');
  renderer.domElement.dispatchEvent(new Event('webglcontextlost'));
  renderer.domElement.dispatchEvent(new Event('webglcontextrestored'));
  update(45, 1);
  assert.equal(draws, 4, 'restoring the context refreshes the shadow even when the sun stays still');
  assert.ok(grazingBias > env.uShadowBias.value, 'low-sun twilight widens shadow bias against grazing acne');

  // Streaming-driven deferred invalidations coalesce within 250 ms instead of redrawing every frame.
  shadow.invalidate(false);
  update(45, 1);
  assert.equal(draws, 4, 'deferred invalidation waits inside the 250 ms coalesce window');
  now += 250;
  update(45, 1);
  assert.equal(draws, 5, 'deferred invalidation flushes once the coalesce window elapses');
});

test('shadow.prepare precompiles custom and fallback depth materials without mutating live mesh materials', async () => {
  const scene = new Scene();
  const liveMat = new MeshBasicMaterial();
  const customDepth = new MeshBasicMaterial();
  const meshA = new Mesh(new BoxGeometry(1, 1, 1), liveMat);
  meshA.layers.enable(SHADOW_LAYER);
  const meshB = new Mesh(new BoxGeometry(1, 1, 1), liveMat);
  meshB.userData.depthMaterial = customDepth;
  const nonCasterMat = new MeshBasicMaterial();
  const nonCaster = new Mesh(new BoxGeometry(1, 1, 1), nonCasterMat);
  scene.add(meshA, meshB, nonCaster);
  const seen = [];
  let targetBound = null;
  const renderer = {
    extensions: { has: name => name === 'KHR_parallel_shader_compile' },
    getRenderTarget: () => null,
    setRenderTarget(value) { targetBound = value; },
    clear() {},
    domElement: new EventTarget(),
    getContext: () => ({ NONE: 0, drawBuffers() {} }),
    render() {},
    compileAsync(obj) {
      obj.traverse(o => { if (o.isMesh) seen.push(o.material); });
      assert.ok(targetBound, 'shadow target is bound while compiling depth shaders');
      return Promise.resolve();
    },
  };
  const env = {
    uShadowMap: {}, uShadowOn: {}, uShadowTexel: { value: new Vector2() },
    uShadowMatrix: { value: new Matrix4() }, uShadowBias: {}, uShadowWorld: {},
  };
  const shadow = createSunShadow(renderer, scene, env, 64);
  await shadow.prepare(scene);
  assert.equal(seen.length, 2, 'non-shadow-casting meshes are excluded from shadow depth compile');
  assert.notEqual(seen[0], liveMat, 'SHADOW_LAYER mesh compiles with fallback depth material');
  assert.equal(seen[1], customDepth, 'custom userData.depthMaterial compiles directly');
  assert.equal(seen.includes(nonCasterMat), false, 'non-caster colour material is never compiled against zero lights');
  assert.equal(meshA.material, liveMat, 'meshA live material is restored');
  assert.equal(meshB.material, liveMat, 'meshB live material is restored');
  assert.equal(targetBound, null, 'previous render target is restored');
});

test('shadow.update configures a slim target and skips invisible subtrees without touching hidden materials', () => {
  const scene = new Scene();
  const visibleMat = new MeshBasicMaterial();
  const hiddenMat = new MeshBasicMaterial();
  const visibleMesh = new Mesh(new BoxGeometry(1, 1, 1), visibleMat);
  visibleMesh.layers.enable(SHADOW_LAYER);
  const hiddenGroup = new Group();
  hiddenGroup.visible = false;
  const hiddenChild = new Mesh(new BoxGeometry(1, 1, 1), hiddenMat);
  hiddenChild.layers.enable(SHADOW_LAYER);
  hiddenGroup.add(hiddenChild);
  const hiddenLeaf = new Mesh(new BoxGeometry(1, 1, 1), hiddenMat);
  hiddenLeaf.layers.enable(SHADOW_LAYER);
  hiddenLeaf.visible = false;
  scene.add(visibleMesh, hiddenGroup, hiddenLeaf);

  let shadowTarget = null;
  let seenVisibleMat = null;
  let seenHiddenChildMat = null;
  let seenHiddenLeafMat = null;
  const renderer = {
    getRenderTarget: () => null,
    setRenderTarget(value) { if (value) shadowTarget = value; },
    clear() {},
    domElement: new EventTarget(),
    getContext: () => ({ NONE: 0, drawBuffers() {} }),
    render() {
      seenVisibleMat = visibleMesh.material;
      seenHiddenChildMat = hiddenChild.material;
      seenHiddenLeafMat = hiddenLeaf.material;
    },
  };
  const env = {
    uShadowMap: {}, uShadowOn: {}, uShadowTexel: { value: new Vector2() },
    uShadowMatrix: { value: new Matrix4() }, uShadowBias: {}, uShadowWorld: {},
  };
  const shadow = createSunShadow(renderer, scene, env, 64);
  assert.equal(shadowTarget.texture.type, UnsignedByteType);
  assert.equal(shadowTarget.texture.generateMipmaps, false);
  assert.equal(shadowTarget.depthBuffer, true);
  assert.equal(shadowTarget.stencilBuffer, false);

  const sun = new Vector3(0.4, 0.8, 0.3).normalize();
  shadow.update(sun, 1);
  assert.notEqual(seenVisibleMat, visibleMat, 'visible caster swaps to depth material during render');
  assert.equal(seenHiddenChildMat, hiddenMat, 'descendant inside visible=false group is skipped');
  assert.equal(seenHiddenLeafMat, hiddenMat, 'directly hidden mesh is skipped');
  assert.equal(visibleMesh.material, visibleMat, 'visible caster material is restored');

  hiddenGroup.visible = true;
  shadow.invalidate(true);
  shadow.update(sun, 1);
  assert.notEqual(seenHiddenChildMat, hiddenMat, 'child swaps once ancestor becomes visible');
  assert.equal(hiddenChild.material, hiddenMat, 'child material is restored');
});
