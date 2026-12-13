import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {prepareRegionBuffers} from '../src/scripts/hero/region-upload.ts';
import {uploadObjectTextures} from '../src/scripts/hero/upload-photo.ts';

test('a district upload shares the final buffers and restores the visible draw even on failure',async()=>{
  const geometry=new THREE.InstancedBufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute([0,0,0,1,0,0,0,1,0],3));
  geometry.setDrawRange(1,2);
  geometry.instanceCount=7;
  const group=new THREE.Group().add(new THREE.Mesh(geometry));
  const camera=new THREE.PerspectiveCamera(),previousTarget={};
  const original=globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame=callback=>setImmediate(callback);
  let target=previousTarget,draws=0;
  const renderer={
    getRenderTarget:()=>target,
    setRenderTarget(value){target=value;},
    render(scene){
      draws++;
      assert.notEqual(target,previousTarget);
      assert.equal(scene.children[0].geometry,geometry);
      assert.deepEqual(geometry.drawRange,{start:0,count:3});
      assert.equal(geometry.instanceCount,1);
      throw new Error('upload failed');
    }
  };
  try{
    await prepareRegionBuffers(renderer,camera,group,()=>false);
    assert.equal(draws,0);
    await assert.rejects(prepareRegionBuffers(renderer,camera,group,()=>true),/upload failed/);
    assert.equal(draws,1);
    assert.deepEqual(geometry.drawRange,{start:1,count:2});
    assert.equal(geometry.instanceCount,7);
    assert.equal(target,previousTarget);
  }finally{
    if(original)globalThis.requestAnimationFrame=original;
    else delete globalThis.requestAnimationFrame;
    geometry.dispose();
    group.children[0].material.dispose();
  }
});

test('uploadObjectTextures initializes unique standard and shader textures and stops when cancelled', async () => {
  const texA = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  const texB = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  const group = new THREE.Group();
  const geo = new THREE.BufferGeometry();
  const mat1 = new THREE.MeshStandardMaterial({ map: texA });
  const mat2 = new THREE.ShaderMaterial({ uniforms: { uPhoto: { value: texB }, uDup: { value: texA } } });
  group.add(new THREE.Mesh(geo, mat1), new THREE.Mesh(geo, mat2));
  const uploaded = [];
  const renderer = { initTexture(t) { uploaded.push(t); } };
  try {
    await uploadObjectTextures(renderer, group, () => true);
    assert.deepEqual(uploaded, [texA, texB], 'each unique texture is initialized once');
    uploaded.length = 0;
    let alive = true;
    await uploadObjectTextures({ initTexture(t) { uploaded.push(t); alive = false; } }, group, () => alive);
    assert.deepEqual(uploaded, [texA], 'stops uploading once needed() becomes false');
  } finally {
    geo.dispose();
    mat1.dispose();
    mat2.dispose();
    texA.dispose();
    texB.dispose();
  }
});

test('prepareRegionBuffers reuses probe target/material per renderer and skips off-frustum meshes', async () => {
  const nearGeo = new THREE.BoxGeometry(2, 2, 2);
  nearGeo.computeBoundingSphere();
  const nearMesh = new THREE.Mesh(nearGeo, new THREE.MeshBasicMaterial());
  nearMesh.position.set(0, 0, -20);
  const farGeo = new THREE.BoxGeometry(2, 2, 2);
  farGeo.computeBoundingSphere();
  const farMesh = new THREE.Mesh(farGeo, new THREE.MeshBasicMaterial());
  farMesh.position.set(0, 0, 500);
  const group = new THREE.Group().add(nearMesh, farMesh);
  const camera = new THREE.PerspectiveCamera(50, 1, 1, 100);
  camera.lookAt(0, 0, -100);
  const seenTargets = new Set();
  const seenMaterials = new Set();
  const seenGeos = [];
  let curTarget = null;
  const renderer = {
    getRenderTarget: () => curTarget,
    setRenderTarget(t) { curTarget = t; },
    render(scene) {
      seenTargets.add(curTarget);
      seenMaterials.add(scene.children[0].material);
      seenGeos.push(scene.children[0].geometry);
    },
  };
  try {
    await prepareRegionBuffers(renderer, camera, group, () => true);
    await prepareRegionBuffers(renderer, camera, group, () => true);
    assert.deepEqual(seenGeos, [nearGeo, nearGeo], 'only frustum-visible geometry is pre-uploaded');
    assert.equal(seenTargets.size, 1, 'probe render target is reused across uploads');
    assert.equal(seenMaterials.size, 1, 'probe material is reused across uploads to prevent shader eviction');
  } finally {
    nearGeo.dispose();
    farGeo.dispose();
    nearMesh.material.dispose();
    farMesh.material.dispose();
  }
});

test('prepareRegionBuffers precompiles the upload probe shader once before first draw', async () => {
  const geo = new THREE.BoxGeometry(2, 2, 2);
  geo.computeBoundingSphere();
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  mesh.position.set(0, 0, -20);
  const group = new THREE.Group().add(mesh);
  const camera = new THREE.PerspectiveCamera(50, 1, 1, 100);
  camera.lookAt(0, 0, -100);
  const order = [];
  let curTarget = null;
  const compiledVariants = [];
  const renderer = {
    extensions: { has: (name) => name === 'KHR_parallel_shader_compile' },
    getContext: () => ({ isContextLost: () => false }),
    getRenderTarget: () => curTarget,
    setRenderTarget(t) { curTarget = t; },
    compileAsync(scene) {
      order.push('compileAsync');
      assert.ok(curTarget, 'probe target bound during compileAsync');
      for (const child of scene.children) {
        compiledVariants.push({
          pos: Boolean(child.geometry.getAttribute('position')),
          normal: Boolean(child.geometry.getAttribute('normal')),
        });
      }
      return Promise.resolve();
    },
    render() {
      order.push('render');
    },
  };
  try {
    await prepareRegionBuffers(renderer, camera, group, () => true);
    await prepareRegionBuffers(renderer, camera, group, () => true);
    assert.deepEqual(
      compiledVariants,
      [
        { pos: true, normal: false },
        { pos: true, normal: true },
      ],
      'probe precompiles both normal-less and normal-bearing MeshBasicMaterial variants',
    );
    assert.deepEqual(order, ['compileAsync', 'render', 'render'], 'probe shader compiles asynchronously once before first draw');
  } finally {
    geo.dispose();
    mesh.material.dispose();
  }
});
