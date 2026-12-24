import * as THREE from 'three';
import { takeHeroAsset } from './startup-assets.ts';
import { versionedAssetUrl } from './asset-cache.ts';
import {expandGzip} from './gzip.ts';
import {hasFrameBudget,yieldFrameWork} from './task-yield.ts';
import { tryLoadKtx2Texture } from './ktx2-textures.ts';
import { markStaticBufferReleased } from './geometry-memory.ts';
import type { Box } from './geo';

export { fetchWithRetry } from './startup-assets.ts';

/** Everything the scene loads from public/kyoto/ (written by tools/kyoto-data). */
export const BASE = '/kyoto/';

type InflateReply={id:number;bytes?:Uint8Array<ArrayBuffer>;error?:string};
const inflating=new Map<number,{resolve:(b:Uint8Array<ArrayBuffer>)=>void;reject:(e:Error)=>void}>();
let decoder:Worker|null|undefined,nextId=0;

function binaryWorker(){
  if(decoder!==undefined)return decoder;
  try{
    decoder=new Worker(new URL('./gzip.worker.ts',import.meta.url),{type:'module'});
    decoder.onmessage=({data}:{data:InflateReply})=>{
      const job=inflating.get(data.id);
      if(!job)return;
      inflating.delete(data.id);
      if(data.bytes)job.resolve(data.bytes);
      else job.reject(new Error(data.error));
    };
    decoder.onerror=()=>{
      decoder?.terminate();decoder=null;
      for(const job of inflating.values())job.reject(new Error('Binary decoder stopped'));
      inflating.clear();
    };
  }catch{decoder=null;}
  return decoder;
}

/**
 * Fetch a gzip-compressed .bin file and return its bytes. Some servers send such files with
 * Content-Encoding: gzip and the browser has already unpacked them, so check the magic bytes.
 */
export async function loadBinary(file: string,priority?:RequestPriority) {
  const res = await takeHeroAsset(BASE + file, priority ? { priority } : undefined);
  if (!res.ok) throw new Error(`${file}: ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  if(bytes.byteLength>=256*1024 && typeof window!=='undefined' && typeof Worker==='function'){
    const worker=binaryWorker();
    if(worker){
      const id=++nextId;
      try{
        return await new Promise<Uint8Array<ArrayBuffer>>((resolve,reject)=>{
          inflating.set(id,{resolve,reject});
          // Keep the compressed input for local recovery if the worker is interrupted.
          worker.postMessage({id,bytes});
        });
      }catch{inflating.delete(id);}
    }
  }
  return expandGzip(bytes);
}

export interface GridMeta {
  box: Box;
  step: number;
  nx: number;
  nz: number;
  file: string;
}

/** A sharper photo over a bounded area, loaded once a view that looks at it is chosen. */
export interface RegionalPhotoMeta {
  box: Box; file: string; size: [number,number]; bytes: number; zoom: number;
  mobile: {file:string;size:[number,number];bytes:number};
}

export interface BasinSheet { id:string; box:Box; uv:Box }
export interface BasinAtlas { file:string; sheets:BasinSheet[] }
export interface TerrainMeta {
  basinTransport?: {file:string;box:Box;q:number;trackBox?:Box};
  otokuni?: RegionalPhotoMeta;
  aerialBasin?: BasinAtlas & {compact:BasinAtlas; mobile:BasinAtlas};
  /** Coarser outer mountains; the original basin grids retain priority. */
  outer?: GridMeta;
  sonobeElevation?: GridMeta;
  naraElevation?: GridMeta;
  aerialOuter?: RegionalPhotoMeta;
  far: GridMeta;
  near: GridMeta;
  aerialWide: { box: Box; file: string; size: [number, number]; high?: { file: string; size: [number, number]; bytes: number; zoom: number } };
  aerialCity: { box: Box; file: string; size: [number, number] };
  arashiyama?: RegionalPhotoMeta & {
    elevation: GridMeta;
    water: {file:string;bytes:number;baseSha256:string};
  };
  /** the slopes below Shogunzuka and Kiyomizu-dera (build_higashiyama.py) */
  higashiyama?: RegionalPhotoMeta;
  kameokaCampus?:RegionalPhotoMeta & {elevation:GridMeta};
  byodoin?:RegionalPhotoMeta;
  tennozan?:RegionalPhotoMeta;
  forestBiome?: { file: string; bytes?: number };
}

/** An elevation grid in metres, decoded from decimetre deltas (see encode_heights in common.py). */
export async function loadGrid(meta: GridMeta, priority?: RequestPriority) {
  const bytes = await loadBinary(meta.file, priority);
  return decodeElevationGrid(bytes, meta.nx, meta.nz);
}

/** Decode signed decimetre deltas straight into the live float grid, with no full-size intermediate. */
export async function decodeElevationGrid(bytes: Uint8Array, nx: number, nz: number) {
  const n = nx * nz;
  if (bytes.length < 2 * n) throw new Error('Truncated elevation grid');
  const delta = (i: number) => (bytes[i] | (bytes[n + i] << 8)) << 16 >> 16;
  const h = new Float32Array(n);
  let rowStart = 0;
  let sliceStart = performance.now();
  for (let j = 0; j < nz; j++) {
    const o = j * nx;
    rowStart += delta(o);
    let v = rowStart;
    h[o] = v / 10;
    for (let i = 1; i < nx; i++) {
      v += delta(o + i);
      h[o + i] = v / 10;
    }
    if ((j & 15) === 15) {
      const elapsed = performance.now() - sliceStart;
      if (!hasFrameBudget(elapsed)) {
        await yieldFrameWork(elapsed);
        sliceStart = performance.now();
      }
    }
  }
  return h;
}

export interface TextureDecodeOptions {
  /** Retain the CPU ImageBitmap after WebGL upload (only needed when CPU Canvas 2D reads pixels post-upload). */
  keepBitmap?: boolean;
}

interface ClosableImageBitmapLike {
  width: number;
  height: number;
  close: () => void;
}

const bitmapReleaseHooked = new WeakSet<THREE.Texture>();
const bitmapUploaded = new WeakSet<THREE.Texture>();

function isClosableImageBitmap(data: unknown): data is ClosableImageBitmapLike {
  if (!data || typeof data !== 'object') return false;
  if (typeof ImageBitmap !== 'undefined' && data instanceof ImageBitmap) return true;
  const candidate = data as { width?: unknown; height?: unknown; close?: unknown; data?: unknown };
  return (
    typeof candidate.close === 'function' &&
    typeof candidate.width === 'number' &&
    typeof candidate.height === 'number' &&
    candidate.data === undefined
  );
}

function closeTextureImageBitmap(texture: THREE.Texture): boolean {
  const data = texture.source?.data;
  if (!isClosableImageBitmap(data)) return false;
  // Capture dimensions before close(), as ImageBitmap.close() zeroes width/height synchronously.
  const width = data.width;
  const height = data.height;
  texture.source.data = { width, height };
  try {
    data.close();
  } catch {
    // Ignore already-closed bitmaps.
  }
  markStaticBufferReleased();
  return true;
}

/**
 * Release a texture's CPU-side `ImageBitmap` backing store once WebGLRenderer uploads it to the GPU.
 * Mirrors `releaseCompressedMipmapsOnUpload`: replaces `source.data` with a lightweight `{ width, height }`
 * dimension stub (preserving GPU telemetry and safe `dispose()`), clears our `onUpdate` hook while
 * preserving any prior `onUpdate`, and marks static CPU buffers as released for context-restore reload.
 */
export function releaseImageBitmapOnUpload(texture: THREE.Texture): THREE.Texture {
  if (!texture || (texture as { isCompressedTexture?: boolean }).isCompressedTexture) return texture;
  if (bitmapReleaseHooked.has(texture)) return texture;
  if (!isClosableImageBitmap(texture.source?.data)) return texture;
  bitmapReleaseHooked.add(texture);
  const prevOnUpdate = texture.onUpdate;
  texture.onUpdate = (uploaded) => {
    if (prevOnUpdate) prevOnUpdate(uploaded);
    if (!uploaded.source?.dataReady) return;
    bitmapUploaded.add(uploaded);
    closeTextureImageBitmap(uploaded);
    uploaded.onUpdate = prevOnUpdate ?? null;
  };
  return texture;
}

/**
 * Release a texture initially decoded with `keepBitmap: true` once CPU sampling is complete.
 * Closes the ImageBitmap immediately if WebGLRenderer already uploaded it (e.g. during shader
 * warmup without KHR_parallel_shader_compile), or arms deferred release on its first GPU upload.
 */
export function releaseKeptImageBitmap(texture: THREE.Texture | null | undefined): THREE.Texture | null | undefined {
  if (!texture || (texture as { isCompressedTexture?: boolean }).isCompressedTexture) return texture;
  if (!isClosableImageBitmap(texture.source?.data)) return texture;
  if (bitmapUploaded.has(texture)) {
    closeTextureImageBitmap(texture);
    return texture;
  }
  return releaseImageBitmapOnUpload(texture);
}

/** Decode before the first GPU upload. Data maps retain their original colour channels. */
export async function decodedTexture(
  url:string,
  priority?:RequestPriority,
  options?:TextureDecodeOptions,
){
  const loadImage=async(source:string)=>{
    const value=await new THREE.TextureLoader().loadAsync(source);
    await (value.image as HTMLImageElement).decode?.();
    return value;
  };
  let texture:THREE.Texture;
  if(typeof createImageBitmap==='function'){
    const res=await takeHeroAsset(url, priority ? { priority } : undefined);
    if(!res.ok)throw new Error(url+' '+res.status);
    const blob=await res.blob();
    // WebGL unpack flags do not flip an ImageBitmap. Apply the same orientation as TextureLoader here.
    const bitmap=await createImageBitmap(blob,{imageOrientation:'flipY',premultiplyAlpha:'none',colorSpaceConversion:'none'}).catch(()=>null);
    if(bitmap){
      texture=new THREE.Texture(bitmap);
      texture.flipY=false;
      texture.addEventListener('dispose',()=>{
        if(texture.source.data===bitmap){
          const width=bitmap.width;
          const height=bitmap.height;
          texture.source.data={width,height};
          try{bitmap.close();}catch{/* already closed */}
        }
      });
      if(!options?.keepBitmap){
        releaseImageBitmapOnUpload(texture);
      }else{
        const prevOnUpdate=texture.onUpdate;
        texture.onUpdate=(uploaded)=>{
          if(prevOnUpdate)prevOnUpdate(uploaded);
          if(!uploaded.source?.dataReady)return;
          bitmapUploaded.add(uploaded);
          uploaded.onUpdate=prevOnUpdate??null;
        };
      }
    }else{
      const objectUrl=URL.createObjectURL(blob);
      try{texture=await loadImage(objectUrl);}
      finally{URL.revokeObjectURL(objectUrl);}
    }
  }else{
    texture=await loadImage(versionedAssetUrl(url));
  }
  texture.needsUpdate=true;
  return texture;
}

export async function loadTexture(
  file:string,
  maxAniso:number,
  priority?:RequestPriority,
  options?:TextureDecodeOptions,
): Promise<THREE.Texture>{
  const compressed=await tryLoadKtx2Texture(BASE,file,maxAniso,priority);
  if(compressed)return compressed;
  const texture=await decodedTexture(BASE+file,priority,options);
  texture.colorSpace=THREE.SRGBColorSpace;
  texture.anisotropy=maxAniso;
  texture.generateMipmaps=true;
  texture.minFilter=THREE.LinearMipmapLinearFilter;
  texture.needsUpdate=true;
  return texture;
}

export async function loadJSON<T>(file: string): Promise<T> {
  const res = await takeHeroAsset(BASE + file);
  if (!res.ok) throw new Error(`${file}: ${res.status}`);
  return res.json() as Promise<T>;
}
