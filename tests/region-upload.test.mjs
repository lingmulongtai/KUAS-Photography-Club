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

test('prepareRegionBuffers pre-uploads off-frustum meshes so mid-flight models do not stall on arrival', async () => {
  const geo = new THREE.BoxGeometry(2, 2, 2);
  geo.computeBoundingSphere();
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  // Place mesh strictly behind the camera so frustum culling would otherwise skip it.
  mesh.position.set(0, 0, 500);
  const group = new THREE.Group().add(mesh);
  const camera = new THREE.PerspectiveCamera(50, 1, 1, 100);
  camera.lookAt(0, 0, -100);
  let draws = 0;
  const renderer = {
    getRenderTarget: () => null,
    setRenderTarget() {},
    render() { draws++; },
  };
  try {
    await prepareRegionBuffers(renderer, camera, group, () => true);
    assert.equal(draws, 1, 'off-frustum visible geometry is still pre-uploaded before scene mount');
  } finally {
    geo.dispose();
    mesh.material.dispose();
  }
});
