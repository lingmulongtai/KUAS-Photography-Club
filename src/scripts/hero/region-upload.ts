import * as THREE from 'three';
import { hasFrameBudget, isLiveScene, nextAnimationFrame, yieldFrameWork, yieldTask } from './task-yield.ts';
import { compileWithTimeout, LIVE_COMPILE_SAFETY_MS } from './shader-compile.ts';

interface UploadProbe {
  scratch: THREE.Scene;
  target: THREE.WebGLRenderTarget;
  probe: THREE.Mesh;
  empty: THREE.BufferGeometry;
  ready: Promise<void> | null;
}

const probes = new WeakMap<THREE.WebGLRenderer, UploadProbe>();

function getProbe(renderer: THREE.WebGLRenderer): UploadProbe {
  let cached = probes.get(renderer);
  if (!cached) {
    const scratch = new THREE.Scene();
    const target = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, stencilBuffer: false });
    const material = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, toneMapped: false });
    // Include a position attribute on the placeholder geometry so Three caches the exact
    // hasPosition=true MeshBasicMaterial variant used when real district geometries bind.
    const empty = new THREE.BufferGeometry();
    empty.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    const probe = new THREE.Mesh(empty, material);
    probe.frustumCulled = false;
    scratch.add(probe);
    cached = { scratch, target, probe, empty, ready: null };
    probes.set(renderer, cached);
  }
  return cached;
}

function ensureProbeReady(renderer: THREE.WebGLRenderer, camera: THREE.Camera, state: UploadProbe): Promise<void> {
  if (state.ready) return state.ready;
  const { probe, target } = state;
  const material = probe.material;
  // Three's WebGLPrograms cache key for MeshBasicMaterial includes `vertexNormals`
  // (`!!geometry.attributes.normal`) as well as `hasPositionAttribute`. Precompile both
  // variants so neither normal-less meshes (e.g. water) nor normal-bearing district meshes
  // ever trigger a lazy renderBufferDirect link during live streaming.
  const makeWarmup = () => {
    const warmup = new THREE.Scene();
    const posOnly = new THREE.BufferGeometry();
    posOnly.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    const posNorm = new THREE.BufferGeometry();
    posNorm.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    posNorm.setAttribute('normal', new THREE.Float32BufferAttribute([], 3));
    warmup.add(new THREE.Mesh(posOnly, material), new THREE.Mesh(posNorm, material));
    return {
      warmup,
      dispose: () => {
        posOnly.dispose();
        posNorm.dispose();
      },
    };
  };
  if (renderer.extensions?.has?.('KHR_parallel_shader_compile') && typeof renderer.compileAsync === 'function') {
    const { warmup, dispose } = makeWarmup();
    const previous = renderer.getRenderTarget();
    let compiled: Promise<unknown>;
    try {
      renderer.setRenderTarget(target);
      compiled = renderer.compileAsync(warmup, camera, warmup);
    } catch (error) {
      dispose();
      throw error;
    } finally {
      renderer.setRenderTarget(previous);
    }
    state.ready = compileWithTimeout(() => compiled, renderer.getContext?.(), isLiveScene() ? LIVE_COMPILE_SAFETY_MS : 12000).finally(dispose);
    return state.ready;
  }
  if (typeof renderer.render === 'function' || typeof renderer.compile === 'function') {
    state.ready = (async () => {
      await (isLiveScene() ? nextAnimationFrame() : yieldTask());
      if (isLiveScene()) await yieldTask();
      const { warmup, dispose } = makeWarmup();
      const previous = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      const gl = renderer.getContext?.();
      const hasRealGl = Boolean(gl && typeof (gl as WebGLRenderingContext).getParameter === 'function');
      try {
        renderer.setRenderTarget(target);
        if (hasRealGl && typeof renderer.render === 'function') {
          for (const child of warmup.children) child.frustumCulled = false;
          renderer.autoClear = false;
          renderer.render(warmup, camera);
        } else if (typeof renderer.compile === 'function') {
          renderer.compile(warmup, camera, warmup);
        }
      } finally {
        renderer.autoClear = prevAutoClear;
        renderer.setRenderTarget(previous);
        dispose();
      }
    })();
    return state.ready;
  }
  state.ready = Promise.resolve();
  return state.ready;
}

/** Precompile the 1x1 upload probe shader during hero startup so first regional upload never links lazily. */
export function warmRegionUploadProbe(renderer: THREE.WebGLRenderer, camera: THREE.Camera): Promise<void> {
  return ensureProbeReady(renderer, camera, getProbe(renderer));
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
  if(!geometries.size||!current())return;
  // Reuse one persistent 1x1 FBO + MeshBasicMaterial per renderer so pre-uploads never re-allocate
  // framebuffers or evict and synchronously recompile the probe shader on every district arrival.
  const state=getProbe(renderer);
  await ensureProbeReady(renderer,camera,state);
  if(!current())return;
  const {scratch,target,probe,empty}=state;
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
