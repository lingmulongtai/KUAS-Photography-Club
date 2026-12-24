import * as THREE from 'three';
import type {loadBuildings} from './buildings-data';
import {loadBinary} from './data';
import type {Env} from './env';
import {BUILDINGS_BOX} from './geo';
import {buildSouthOverview,overviewBatch,type OverviewBuilding} from './south-overview';
import {releaseAttributeOnUpload} from './geometry-memory.ts';
import {freezeStaticObject} from './static-scene.ts';

type Survey=Awaited<ReturnType<typeof loadBuildings>>;

const BLOCK_FLOATS = 7;
const DEFAULT_MAX_FALLBACK_BLOCKS = 4096;

export interface DistantBasinOptions {
  /**
   * When true, skip retaining live-survey fallback blocks in JS memory because the prebuilt
   * `kyoto-horizon.bin.gz` archive is available (0 bytes retained during normal Kyoto play).
   */
  hasHorizonArchive?: boolean;
  /** Archive path relative to `/kyoto/` (default `'kansai/kyoto-horizon.bin.gz'`). */
  archiveUrl?: string;
  /**
   * Maximum fallback skyline buildings retained in compact Float32Array form (28 B/building)
   * if `hasHorizonArchive` is false/unset (default `4096` ≈ 112 KB max vs 15–25 MB JS arrays).
   */
  maxFallbackBlocks?: number;
}

function packFallbackBlocks(data: Survey, budget: number): Float32Array | null {
  if (budget <= 0) return null;
  let totalQualifying = 0;
  for (const b of data.boxes) {
    if (b.h >= 12 || Math.max(b.w, b.d) >= 24) totalQualifying++;
  }
  for (const p of data.polys) {
    let w = Infinity, n = Infinity, e = -Infinity, s = -Infinity;
    for (let i = 0; i < p.ring.length; i += 2) {
      w = Math.min(w, p.ring[i]); e = Math.max(e, p.ring[i]);
      n = Math.min(n, p.ring[i + 1]); s = Math.max(s, p.ring[i + 1]);
    }
    if (p.h >= 12 || Math.max(e - w, s - n) >= 24) totalQualifying++;
  }
  if (!totalQualifying) return null;

  const take = Math.min(totalQualifying, budget);
  const stride = totalQualifying / take;
  const packed = new Float32Array(take * BLOCK_FLOATS);
  let seen = 0;
  let written = 0;
  let nextPick = 0;

  const push = (x: number, z: number, w: number, d: number, h: number, angle: number, ground: number) => {
    const idx = seen++;
    if (written >= take || idx < nextPick) return;
    const o = written * BLOCK_FLOATS;
    packed[o] = x;
    packed[o + 1] = z;
    packed[o + 2] = w;
    packed[o + 3] = d;
    packed[o + 4] = h;
    packed[o + 5] = angle;
    packed[o + 6] = ground;
    written++;
    nextPick = Math.floor(written * stride);
  };

  for (const b of data.boxes) {
    if (b.h >= 12 || Math.max(b.w, b.d) >= 24) push(b.x, b.z, b.w, b.d, b.h, b.angle, b.ground);
  }
  for (const p of data.polys) {
    let w = Infinity, n = Infinity, e = -Infinity, s = -Infinity;
    for (let i = 0; i < p.ring.length; i += 2) {
      w = Math.min(w, p.ring[i]); e = Math.max(e, p.ring[i]);
      n = Math.min(n, p.ring[i + 1]); s = Math.max(s, p.ring[i + 1]);
    }
    if (p.h >= 12 || Math.max(e - w, s - n) >= 24) push((w + e) / 2, (n + s) / 2, e - w, s - n, p.h, 0, p.ground);
  }
  return written === take ? packed : packed.subarray(0, written * BLOCK_FLOATS);
}

function unpackFallbackBlocks(packed: Float32Array): OverviewBuilding[] {
  const count = Math.floor(packed.length / BLOCK_FLOATS);
  const blocks: OverviewBuilding[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * BLOCK_FLOATS;
    blocks[i] = [packed[o], packed[o + 1], packed[o + 2], packed[o + 3], packed[o + 4], packed[o + 5], packed[o + 6]];
  }
  return blocks;
}

export function* horizonBlockSteps(survey:Survey){
  const blocks:OverviewBuilding[]=[];
  let processed=0;
  for(const b of survey.boxes){
    if(b.h>=12 || Math.max(b.w,b.d)>=24)blocks.push([b.x,b.z,b.w,b.d,b.h,b.angle,b.ground]);
    if(++processed%4096===0)yield;
  }
  for(const p of survey.polys){
    let w=Infinity,n=Infinity,e=-Infinity,s=-Infinity;
    for(let i=0;i<p.ring.length;i+=2){
      w=Math.min(w,p.ring[i]);e=Math.max(e,p.ring[i]);n=Math.min(n,p.ring[i+1]);s=Math.max(s,p.ring[i+1]);
    }
    if(p.h>=12 || Math.max(e-w,s-n)>=24)blocks.push([(w+e)/2,(n+s)/2,e-w,s-n,p.h,0,p.ground]);
    if(++processed%1024===0)yield;
  }
  return blocks;
}

export function horizonBatches(env:Env,bytes:Uint8Array<ArrayBuffer>){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const count=view.getUint32(0,true),batches:THREE.InstancedMesh[]=[];
  let offset=4;
  try{
    if(!count || count>32)throw Error('Invalid Kyoto horizon header');
    for(let i=0;i<count;i++){
      const instances=view.getUint32(offset,true),start=offset+20;
      if(!instances || instances>(bytes.length-start)/64)throw Error('Truncated Kyoto horizon');
      const batch=overviewBatch(env,0).mesh;batches.push(batch);
      batch.instanceMatrix=new THREE.InstancedBufferAttribute(new Float32Array(bytes.buffer,bytes.byteOffset+start,instances*16),16);
      releaseAttributeOnUpload(batch.instanceMatrix);
      batch.count=instances;
      const box=new THREE.Vector3(view.getFloat32(offset+4,true),view.getFloat32(offset+8,true),view.getFloat32(offset+12,true));
      batch.boundingSphere=new THREE.Sphere(box,view.getFloat32(offset+16,true));
      offset=start+instances*64;
    }
    if(offset!==bytes.byteLength)throw Error('Unexpected Kyoto horizon length');
    return batches;
  }catch(error){
    for(const b of batches){b.geometry.dispose();b.dispose();(b.material as THREE.Material).dispose();}
    throw error;
  }
}

/** Keep Kyoto's measured skyline on the horizon after individual houses become subpixel. */
export function distantBasin(
  env:Env,
  scene:THREE.Scene,
  ground:(x:number,z:number)=>number,
  prepare:(model:THREE.Object3D)=>Promise<unknown>,
  options?:DistantBasinOptions,
){
  const detail=new THREE.Group(),horizon=freezeStaticObject(new THREE.Group());
  detail.name='kyoto-basin-detail';horizon.name='kyoto-basin-horizon';
  horizon.visible=false;
  scene.add(detail,horizon);
  const archiveUrl = options?.archiveUrl ?? 'kansai/kyoto-horizon.bin.gz';
  const maxFallbackBlocks = options?.maxFallbackBlocks !== undefined
    ? Math.max(0, Math.floor(options.maxFallbackBlocks))
    : (options?.hasHorizonArchive ? 0 : DEFAULT_MAX_FALLBACK_BLOCKS);
  // Pack emergency fallback blocks into compact Float32Arrays (28 B/building, capped at <= 112 KB)
  // instead of retaining 80k-120k heap-allocated 7-element JS arrays (~15-25 MB) while inside Kyoto.
  const pendingPacked:Float32Array[]=[];
  let retainedBlocks=0;
  let building=false,ready=false,requested=false;
  let archived=false,archiveTried=false,reading=false,lastFallback=false;
  let archiveFailedAt=-Infinity;
  const ARCHIVE_RETRY_MS=30_000;
  async function build(){
    if(building)return;
    building=true;
    try{
      while(pendingPacked.length){
        const packed=pendingPacked[0];
        if(packed.length){
          const blocks=unpackFallbackBlocks(packed);
          const {mesh}=await buildSouthOverview(env,blocks,ground);
          await prepare(mesh);
          horizon.add(freezeStaticObject(mesh));
        }
        pendingPacked.shift();
      }
      retainedBlocks=0;
      ready=horizon.children.length>0;
    }finally{building=false;}
  }
  function requestBuild(){
    if(ready||requested||reading||pendingPacked.length===0)return;
    requested=true;
    void build().catch(error=>console.warn('Distant Kyoto skyline unavailable',error)).finally(()=>{requested=false;});
  }
  function loadArchive(){
    if(archiveTried||reading)return;
    archiveTried=true;reading=true;
    // Fetch the prebuilt skyline only once the camera travels well outside Kyoto.
    // If the baked data cannot be read, the registered live surveys build the same skyline.
    void loadBinary(archiveUrl,'low').then(async bytes=>{
      const batches=horizonBatches(env,bytes);
      try{
        await prepare(batches[0]);
        for(const b of batches)freezeStaticObject(b);
        horizon.add(...batches);
        archived=ready=true;pendingPacked.length=0;retainedBlocks=0;
      }catch(error){
        for(const b of batches){b.geometry.dispose();b.dispose();(b.material as THREE.Material).dispose();}
        throw error;
      }
    }).catch(error=>{
      archiveFailedAt=performance.now();
      console.warn('Using live surveys for the Kyoto horizon',error);
    }).finally(()=>{
      reading=false;
      if(!archived && lastFallback)requestBuild();
    });
  }
  return {detail,register(data:Survey){
    if(archived || maxFallbackBlocks<=0)return;
    const remaining=maxFallbackBlocks-retainedBlocks;
    if(remaining<=0)return;
    const packed=packFallbackBlocks(data,remaining);
    if(packed && packed.length){
      pendingPacked.push(packed);
      retainedBlocks+=packed.length/BLOCK_FLOATS;
      ready=false;
    }
  },update(x:number,z:number,focal:number){
    const [w,n,e,s]=BUILDINGS_BOX;
    const distance=Math.hypot(Math.max(w-x,0,x-e),Math.max(n-z,0,z-s));
    const cutoff=Math.max(19000,focal*18);
    lastFallback=distance>cutoff*.65;
    if(lastFallback && !ready && !reading){
      if(!archiveTried){
        loadArchive();
      }else if(pendingPacked.length>0){
        requestBuild();
      }else if(!archived && performance.now()-archiveFailedAt>=ARCHIVE_RETRY_MS){
        archiveTried=false;
        loadArchive();
      }
    }
    const far=ready && horizon.children.length>0 && distance>cutoff*(horizon.visible ? .92 : 1);
    horizon.visible=far;
    detail.visible=!far;
    return far;
  }};
}
