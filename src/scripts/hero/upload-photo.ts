import * as THREE from 'three';
import { nextAnimationFrame } from './task-yield.ts';

const CHUNK_THRESHOLD_PIXELS = 512 * 512;
const DEFAULT_SLICE_PIXELS = 512 * 512;
/** Per-frame upload budget for streamed uncompressed ImageBitmap tiles (~512 KB RGBA/frame). */
export const STREAM_SLICE_PIXELS = 128 * 1024;

type DynamicNumber = number | (() => number);

export interface UploadPhotoOptions {
  /** Animation frames to yield between sub-image slices (default 1; >1 spreads work during flight). */
  paceFrames?: DynamicNumber;
  /** Minimum wall-clock milliseconds between sub-image slices across the renderer (default 0). */
  minSliceIntervalMs?: DynamicNumber;
  /** Maximum pixels uploaded per copyTextureToTexture slice (default 512*512). */
  slicePixels?: DynamicNumber;
}

const rendererLastSliceAt = new WeakMap<object, number>();
const uploadedTextureVersions = new WeakMap<object, WeakMap<THREE.Texture, number>>();

/** Clear cached upload markers for `renderer` after a WebGL context loss so textures re-upload cleanly. */
export function clearUploadedTextures(renderer: THREE.WebGLRenderer): void {
  uploadedTextureVersions.delete(renderer);
  rendererLastSliceAt.delete(renderer);
}

function getUploadedMap(renderer: THREE.WebGLRenderer): WeakMap<THREE.Texture, number> {
  let map = uploadedTextureVersions.get(renderer);
  if (!map) {
    map = new WeakMap<THREE.Texture, number>();
    uploadedTextureVersions.set(renderer, map);
  }
  return map;
}

/**
 * Return true when `texture` is already uploaded to `renderer` at its current `version`.
 * Prevents `uploadObjectTextures` from re-allocating and slice-reuploading shared `env` / `boundary` /
 * already-uploaded orthophoto textures on every streamed regional ground patch or building tile.
 */
export function isTextureAlreadyUploaded(renderer: THREE.WebGLRenderer, texture: THREE.Texture): boolean {
  if (texture.source?.dataReady === false) return false;
  if (uploadedTextureVersions.get(renderer)?.get(texture) === texture.version) return true;
  const props = (
    renderer as unknown as {
      properties?: { get?: (t: THREE.Texture) => { __webglTexture?: unknown; __version?: number } | undefined };
    }
  ).properties?.get?.(texture);
  return Boolean(props?.__webglTexture && props.__version === texture.version);
}

function markTextureUploaded(renderer: THREE.WebGLRenderer, texture: THREE.Texture): void {
  const map = getUploadedMap(renderer);
  map.set(texture, texture.version);
  texture.addEventListener('dispose', () => {
    map.delete(texture);
  });
}

function resolveNumber(value: DynamicNumber | undefined, fallback: number): number {
  const raw = typeof value === 'function' ? value() : value;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

/** Compute how many scanline rows fit inside the per-frame upload pixel budget. */
export function computeUploadSliceRows(width: number, slicePixels = STREAM_SLICE_PIXELS): number {
  if (width <= 0) return 1;
  return Math.max(1, Math.floor(slicePixels / width));
}

/** Return false for render-target textures or textures whose backing image/bitmap/mipmaps are missing or closed (0x0). */
export function hasValidSource(texture: THREE.Texture): boolean {
  if ((texture as { isRenderTargetTexture?: boolean }).isRenderTargetTexture) return false;
  if ((texture as { isCompressedTexture?: boolean }).isCompressedTexture) {
    const mipmaps = (texture as THREE.CompressedTexture).mipmaps;
    return Array.isArray(mipmaps)
      && mipmaps.length > 0
      && mipmaps.every((mip) => !!mip && mip.width > 0 && mip.height > 0 && (mip.data?.byteLength ?? 0) > 0);
  }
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
  if(isTextureAlreadyUploaded(renderer,texture))return;
  let disposed=false;
  const onDispose=()=>{disposed=true;};
  texture.addEventListener('dispose',onDispose);
  const canUpload=()=>!disposed&&needed()&&hasValidSource(texture);
  try{
    if((texture as { isCompressedTexture?: boolean }).isCompressedTexture){
      if(!canUpload())return;
      // Compressed textures already carry precomputed GPU-ready mipmaps; initTexture uploads
      // via compressedTexSubImage2D with zero main-thread decode or runtime mip generation.
      renderer.initTexture(texture);
      markTextureUploaded(renderer,texture);
      return;
    }
    const image=texture.image as { width?: number; height?: number };
    const width=image.width??0, height=image.height??0;
    if(typeof ImageBitmap==='undefined'||!(image instanceof ImageBitmap)||texture.flipY||width*height<=CHUNK_THRESHOLD_PIXELS){
      if(!canUpload())return;
      renderer.initTexture(texture);
      markTextureUploaded(renderer,texture);
      return;
    }
    // Allocate all levels but defer the pixels. A single 2048–4096 px photo can otherwise stall a 120 Hz frame.
    texture.source.dataReady=false;
    try{
      if(!canUpload())return;
      renderer.initTexture(texture);
    }finally{texture.source.dataReady=true;}
    const generate=texture.generateMipmaps;
    const offset=new THREE.Vector2(),region=new THREE.Box2();
    const source=new THREE.Texture(image);
    try{
      for(let y=0;y<height;){
        const paceFrames=Math.max(1,Math.round(resolveNumber(options?.paceFrames,1)));
        for(let step=0;step<paceFrames;step++){
          await nextAnimationFrame();
          if(!canUpload())return;
        }
        while(true){
          const minInterval=Math.max(0,resolveNumber(options?.minSliceIntervalMs,0));
          const lastAt=rendererLastSliceAt.get(renderer)??-Infinity;
          if(minInterval<=0 || performance.now()-lastAt>=minInterval)break;
          await nextAnimationFrame();
          if(!canUpload())return;
        }
        const slicePixels=Math.max(64*64,Math.round(resolveNumber(options?.slicePixels,DEFAULT_SLICE_PIXELS)));
        const rows=computeUploadSliceRows(width,slicePixels);
        const sliceHeight=Math.min(rows,height-y);
        // Both textures use the already flipped bitmap, so row zero is the southern edge.
        region.min.set(0,y);region.max.set(width,y+sliceHeight);
        texture.generateMipmaps=generate && y+sliceHeight===height;
        rendererLastSliceAt.set(renderer,performance.now());
        renderer.copyTextureToTexture(source,texture,region,offset.set(0,y));
        y+=sliceHeight;
      }
      if(canUpload()&&texture.source.dataReady){
        markTextureUploaded(renderer,texture);
        texture.onUpdate?.(texture);
      }
    }catch{
      if(!canUpload())return;
      // Fall back to a complete upload if the driver cannot copy subregions.
      texture.generateMipmaps=generate;
      texture.needsUpdate=true;
      renderer.initTexture(texture);
      markTextureUploaded(renderer,texture);
    }finally{texture.generateMipmaps=generate;source.dispose();}
  }finally{texture.removeEventListener('dispose',onDispose);}
}

/** Pre-upload every unique texture referenced by an offscreen model across animation frames. */
export async function uploadObjectTextures(
  renderer:THREE.WebGLRenderer,
  root:THREE.Object3D,
  needed:()=>boolean,
  options?:UploadPhotoOptions,
){
  const textures=new Set<THREE.Texture>();
  root.traverse(obj=>{
    if(!(obj instanceof THREE.Mesh))return;
    const materials=Array.isArray(obj.material)?obj.material:[obj.material];
    for(const material of materials){
      if(!material)continue;
      for(const value of Object.values(material)){
        if(value instanceof THREE.Texture&&hasValidSource(value)&&!isTextureAlreadyUploaded(renderer,value))textures.add(value);
      }
      if(material instanceof THREE.ShaderMaterial){
        for(const uniform of Object.values(material.uniforms)){
          if(uniform?.value instanceof THREE.Texture&&hasValidSource(uniform.value)&&!isTextureAlreadyUploaded(renderer,uniform.value))textures.add(uniform.value);
        }
      }
    }
  });
  if(textures.size===0)return;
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
      if(disposed.has(texture)||!hasValidSource(texture)||isTextureAlreadyUploaded(renderer,texture))continue;
      await nextAnimationFrame();
      if(!needed())return;
      if(disposed.has(texture)||!hasValidSource(texture)||isTextureAlreadyUploaded(renderer,texture))continue;
      await uploadPhoto(renderer,texture,()=>!disposed.has(texture)&&needed(),options);
    }
  }finally{
    for(const [texture,onDispose] of listeners)texture.removeEventListener('dispose',onDispose);
  }
}
