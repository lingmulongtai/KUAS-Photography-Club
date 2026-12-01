import * as THREE from 'three';
import { hasFrameBudget, yieldFrameWork } from './task-yield.ts';

interface UploadProbe {
  scratch: THREE.Scene;
  target: THREE.WebGLRenderTarget;
  probe: THREE.Mesh;
  empty: THREE.BufferGeometry;
}

const probes = new WeakMap<THREE.WebGLRenderer, UploadProbe>();

function getProbe(renderer: THREE.WebGLRenderer): UploadProbe {
  let cached = probes.get(renderer);
  if (!cached) {
    const scratch = new THREE.Scene();
    const target = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, stencilBuffer: false });
    const material = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, toneMapped: false });
    const empty = new THREE.BufferGeometry();
    const probe = new THREE.Mesh(empty, material);
    probe.frustumCulled = false;
    scratch.add(probe);
    cached = { scratch, target, probe, empty };
    probes.set(renderer, cached);
  }
  return cached;
}

/** Populate visible geometry buffers incrementally before swapping a district into the live scene. */
export async function prepareRegionBuffers(renderer:THREE.WebGLRenderer,camera:THREE.Camera,group:THREE.Object3D,current:()=>boolean){
  group.updateMatrixWorld(true);
  camera.updateMatrixWorld();
  const frustum=new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
  const geometries=new Set<THREE.BufferGeometry>();
  group.traverseVisible(object=>{
    const mesh=object as THREE.Mesh;
    if(mesh.geometry && (!mesh.frustumCulled||!mesh.geometry.boundingSphere||frustum.intersectsObject(mesh)))geometries.add(mesh.geometry);
  });
  if(!geometries.size)return;
  // Reuse one persistent 1x1 FBO + MeshBasicMaterial per renderer so pre-uploads never re-allocate
  // framebuffers or evict and synchronously recompile the probe shader on every district arrival.
  const {scratch,target,probe,empty}=getProbe(renderer);
  const uploaded=new Set<THREE.BufferAttribute | THREE.InterleavedBuffer>();
  try{
    let budget=0,sliceStart=0;
    for(const geometry of geometries){
      if(budget<=0||!hasFrameBudget(performance.now()-sliceStart)){
        await yieldFrameWork(sliceStart?performance.now()-sliceStart:0);
        if(!current())return;
        budget=512*1024;sliceStart=performance.now();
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
        probe.geometry=empty;
        renderer.setRenderTarget(previous);
        geometry.setDrawRange(range.start,range.count);
        if(instances!==null && geometry instanceof THREE.InstancedBufferGeometry)geometry.instanceCount=instances;
      }
    }
  }finally{probe.geometry=empty;}
}
