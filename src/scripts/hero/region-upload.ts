import * as THREE from 'three';
import { hasFrameBudget, nextAnimationFrame } from './task-yield.ts';

/** Populate geometry vertex/index buffers incrementally before swapping a model into the visible scene. */
export async function prepareRegionBuffers(renderer:THREE.WebGLRenderer,camera:THREE.Camera,group:THREE.Object3D,current:()=>boolean){
  group.updateMatrixWorld(true);
  camera.updateMatrixWorld();
  const geometries=new Set<THREE.BufferGeometry>();
  // Upload every visible geometry regardless of current camera frustum so mid-flight models
  // do not defer multi-megabyte bufferData stalls to the arrival frame when the camera turns.
  group.traverseVisible(object=>{
    const mesh=object as THREE.Mesh;
    if(mesh.geometry)geometries.add(mesh.geometry);
  });
  if(!geometries.size)return;
  const scratch=new THREE.Scene(),target=new THREE.WebGLRenderTarget(1,1,{depthBuffer:false,stencilBuffer:false});
  const material=new THREE.MeshBasicMaterial({colorWrite:false,depthWrite:false,toneMapped:false});
  const probe=new THREE.Mesh(new THREE.BufferGeometry(),material),empty=probe.geometry;
  probe.frustumCulled=false;
  scratch.add(probe);
  const uploaded=new Set<THREE.BufferAttribute | THREE.InterleavedBuffer>();
  try{
    let budget=0,sliceStart=0;
    for(const geometry of geometries){
      if(budget<=0||!hasFrameBudget(performance.now()-sliceStart)){
        await nextAnimationFrame();
        if(!current())return;
        budget=256*1024;sliceStart=performance.now();
      }
      const attributes=[...Object.values(geometry.attributes),geometry.index];
      for(const attribute of attributes){
        if(!attribute)continue;
        const data=attribute instanceof THREE.InterleavedBufferAttribute?attribute.data:attribute;
        if(!uploaded.has(data)){uploaded.add(data);budget-=data.array.byteLength;}
      }
      const range={...geometry.drawRange},instances=geometry instanceof THREE.InstancedBufferGeometry?geometry.instanceCount:null;
      const previous=renderer.getRenderTarget();
      try{
        // Three uploads the attributes shared with the final draw. Only one triangle is submitted here.
        probe.geometry=geometry;geometry.setDrawRange(0,3);
        if(geometry instanceof THREE.InstancedBufferGeometry)geometry.instanceCount=Math.min(1,geometry.instanceCount);
        renderer.setRenderTarget(target);
        renderer.render(scratch,camera);
      }finally{
        renderer.setRenderTarget(previous);
        geometry.setDrawRange(range.start,range.count);
        if(instances!==null && geometry instanceof THREE.InstancedBufferGeometry)geometry.instanceCount=instances;
      }
    }
  }finally{target.dispose();material.dispose();empty.dispose();}
}
