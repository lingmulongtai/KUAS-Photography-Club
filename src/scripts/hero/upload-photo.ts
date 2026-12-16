import * as THREE from 'three';
import { nextAnimationFrame } from './task-yield.ts';

const CHUNK_THRESHOLD_PIXELS = 512 * 512;
const SLICE_PIXELS = 1024 * 1024;

export interface UploadPhotoOptions {
  /** Animation frames to yield between sub-image slices (default 1; >1 spreads work during flight). */
  paceFrames?: number;
  /** Minimum wall-clock milliseconds between sub-image slices (default 0; >0 bounds upload rate at high FPS). */
  minSliceIntervalMs?: number;
}

/** Return false for render-target textures or textures whose backing image/bitmap is missing or closed (0x0). */
export function hasValidSource(texture: THREE.Texture): boolean {
  if ((texture as { isRenderTargetTexture?: boolean }).isRenderTargetTexture) return false;
  const image = texture.image as
    | { width?: number; height?: number }
    | Array<{ width?: number; height?: number } | null | undefined>
    | null
    | undefined;
  if (!image) return false;
  if (Array.isArray(image)) {
    return image.length > 0 && image.every((item) => !!item && (item.width ?? 0) > 0 && (item.height ?? 0) > 0);
  }
  return (image.width ?? 0) > 0 && (image.height ?? 0) > 0;
}

/** Keep the original bitmap for context restoration. Publish the texture after its full mip chain exists. */
export async function uploadPhoto(
  renderer:THREE.WebGLRenderer,
  texture:THREE.Texture,
  needed:()=>boolean,
  options?:UploadPhotoOptions,
){
  if(!needed()||!hasValidSource(texture))return;
  let disposed=false;
  const onDispose=()=>{disposed=true;};
  texture.addEventListener('dispose',onDispose);
  const canUpload=()=>!disposed&&needed()&&hasValidSource(texture);
  const paceFrames=Math.max(1,Math.round(options?.paceFrames??1));
  const minSliceIntervalMs=Math.max(0,options?.minSliceIntervalMs??0);
  try{
    const image=texture.image as { width?: number; height?: number };
    const width=image.width??0, height=image.height??0;
    if(typeof ImageBitmap==='undefined'||!(image instanceof ImageBitmap)||texture.flipY||width*height<=CHUNK_THRESHOLD_PIXELS){
      if(!canUpload())return;
      renderer.initTexture(texture);
      return;
    }
    // Allocate all levels but defer the pixels. A single 2048–4096 px photo can otherwise stall a 120 Hz frame.
    texture.source.dataReady=false;
    try{
      if(!canUpload())return;
      renderer.initTexture(texture);
    }finally{texture.source.dataReady=true;}
    const generate=texture.generateMipmaps,rows=Math.max(1,Math.floor(SLICE_PIXELS/width));
    const offset=new THREE.Vector2(),region=new THREE.Box2();
    const source=new THREE.Texture(image);
    let lastSliceAt=-Infinity;
    try{
      for(let y=0;y<height;y+=rows){
        for(let step=0;step<paceFrames;step++){
          await nextAnimationFrame();
          if(!canUpload())return;
        }
        while(minSliceIntervalMs>0 && performance.now()-lastSliceAt<minSliceIntervalMs){
          await nextAnimationFrame();
          if(!canUpload())return;
        }
        const sliceHeight=Math.min(rows,height-y);
        // Both textures use the already flipped bitmap, so row zero is the southern edge.
        region.min.set(0,y);region.max.set(width,y+sliceHeight);
        texture.generateMipmaps=generate && y+sliceHeight===height;
        renderer.copyTextureToTexture(source,texture,region,offset.set(0,y));
        lastSliceAt=performance.now();
      }
    }catch{
      if(!canUpload())return;
      // Fall back to a complete upload if the driver cannot copy subregions.
      texture.generateMipmaps=generate;
      texture.needsUpdate=true;
      renderer.initTexture(texture);
    }finally{texture.generateMipmaps=generate;source.dispose();}
  }finally{texture.removeEventListener('dispose',onDispose);}
}

/** Pre-upload every unique texture referenced by an offscreen model across animation frames. */
export async function uploadObjectTextures(renderer:THREE.WebGLRenderer,root:THREE.Object3D,needed:()=>boolean){
  const textures=new Set<THREE.Texture>();
  root.traverse(obj=>{
    if(!(obj instanceof THREE.Mesh))return;
    const materials=Array.isArray(obj.material)?obj.material:[obj.material];
    for(const material of materials){
      if(!material)continue;
      for(const value of Object.values(material)){
        if(value instanceof THREE.Texture&&hasValidSource(value))textures.add(value);
      }
      if(material instanceof THREE.ShaderMaterial){
        for(const uniform of Object.values(material.uniforms)){
          if(uniform?.value instanceof THREE.Texture&&hasValidSource(uniform.value))textures.add(uniform.value);
        }
      }
    }
  });
  const disposed=new Set<THREE.Texture>();
  const listeners=new Map<THREE.Texture,()=>void>();
  for(const texture of textures){
    const onDispose=()=>{disposed.add(texture);};
    listeners.set(texture,onDispose);
    texture.addEventListener('dispose',onDispose);
  }
  try{
    for(const texture of textures){
      if(!needed())return;
      if(disposed.has(texture)||!hasValidSource(texture))continue;
      await nextAnimationFrame();
      if(!needed())return;
      if(disposed.has(texture)||!hasValidSource(texture))continue;
      await uploadPhoto(renderer,texture,()=>!disposed.has(texture)&&needed());
    }
  }finally{
    for(const [texture,onDispose] of listeners)texture.removeEventListener('dispose',onDispose);
  }
}
