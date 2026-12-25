import * as THREE from 'three';
import {lonLat,tileXY,type Ring} from '../kansai/coordinates';
import {inflate,json} from '../kansai/sources';
import type {Env} from './env';
import {residentHouseBatch} from './buildings';
import {landmarkClearings} from './landmark-clearings';
import {SURVEY_DISTRICTS} from './survey-facade';
import {facadeKind} from '../kansai/city-footprint';
import type {PlacedHouse} from './panorama-blocks';
import {ORIGIN,M_PER_DEG_LAT,M_PER_DEG_LON,toLocal,type Box} from './geo';
import {regionalBudgetForTier,type RegionalQualityBudget} from './adaptive-quality';
import {buildingLodBudgetForTier} from './building-lod';
import {hasFrameBudget,yieldFrameWork} from './task-yield';
import {freezeStaticObject,type StaticGroupCuller} from './static-scene';
import type {BuildingColliderWorld} from './building-collider';
import type {BoxBuilding} from './buildings-data';

type FarLodHandle={farMat:THREE.Material;isFar:boolean;setFar(far:boolean):void;dispose():void};
type Tile={key:string;x:number;y:number};
type Batch={group:THREE.Group;batches:{mesh:Awaited<ReturnType<typeof residentHouseBatch>>;count:number}[];mask:THREE.DataTexture};
function dispose(batch:Batch){
  for(const {mesh} of batch.batches){
    (mesh.userData.farLod as FarLodHandle|undefined)?.dispose();
    mesh.geometry.dispose();mesh.material.dispose();
  }
  batch.mask.dispose();
}
const district=(x:number,y:number)=>x+'/'+y;

/** Update a 16x16 neighborhood mask buffer in-place; returns true only when at least one cell changed. */
export function updateNeighborhoodMask(
  data: Uint8Array,
  tileX: number,
  tileY: number,
  near: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (let i = 0; i < 256; i++) {
    const next = near.has('16/' + (tileX * 16 + (i & 15)) + '/' + (tileY * 16 + (i >> 4))) ? 255 : 0;
    if (data[i] !== next) {
      data[i] = next;
      changed = true;
    }
  }
  return changed;
}

// A district draws its flat and pitched roofs from the same 8-byte footprint records.
export async function regionalNeighborhoods(scene:THREE.Scene,env:Env,ground:(x:number,z:number)=>number,
  lite:boolean,prepare:(model:THREE.Object3D)=>Promise<unknown>,uploadModel?:(model:THREE.Object3D,current:()=>boolean)=>Promise<void>,culler?:StaticGroupCuller,collider?:BuildingColliderWorld){
  const [{tiles,profiled=[]},catalogue]=await Promise.all([
    json<{tiles:Record<string,number>;profiled?:string[]}>('neighborhoods/index.json'),
    json<{id:string;rings:Ring[]}[]>('landmarks/index.json'),
  ]);
  // A modelled landmark replaces its surveyed house; survey districts keep theirs as the far LOD.
  const modelled=landmarkClearings(catalogue.filter(r=>!SURVEY_DISTRICTS.has(r.id)).map(({rings})=>({rings})));
  const survey=new Set(profiled);
  const activeBox={value:new THREE.Vector4(1,1,0,0)};
  const loaded=new Map<string,Batch>(),pending=new Set<string>(),pendingJobs=new Map<string,Promise<void>>(),retry=new Map<string,number>();
  let wanted=new Map<string,Tile>(),previous='',next=0,near=new Set<string>();
  const maskFor=({x,y}:Tile,mask:THREE.DataTexture)=>{
    const data=mask.image.data as Uint8Array;
    if(updateNeighborhoodMask(data,x,y,near))mask.needsUpdate=true;
  };
  async function create(t:Tile){
    const res=await fetch('/kansai/neighborhoods/'+t.x+'-'+t.y+'.bin.gz');
    if(!res.ok)throw new Error('Roof survey '+res.status);
    const bytes=new Uint8Array(await inflate(new Uint8Array(await res.arrayBuffer())));
    if(!wanted.has(t.key))return;
    const count=tiles[t.key],data=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    const strideBytes=survey.has(t.key)?10:8;
    if(bytes.length!==count*strideBytes)throw new Error('Incomplete roof survey '+t.key);
    const roofs=[{houses:[] as PlacedHouse[],slots:[] as number[]},{houses:[] as PlacedHouse[],slots:[] as number[]}];
    // Scatter the prefix uniformly so far LOD retains streets throughout the district.
    let stride=1597;
    function gcd(a:number,b:number):number{return b?gcd(b,a%b):a;}
    while(gcd(stride,count)!==1)stride++;
    let sliceStart=performance.now();
    const colliderBoxes:BoxBuilding[]=[];
    let minBX=Infinity,minBZ=Infinity,maxBX=-Infinity,maxBZ=-Infinity;
    for(let i=0;i<count;i++){
      const k=((i*stride)%count)*strideBytes,u=data.getUint16(k,true)/65535,v=data.getUint16(k+2,true)/65535;
      const [lon,lat]=lonLat(t.x+u,t.y+v,12),{x,z}=toLocal(lat,lon);
      if(modelled(x,z))continue;
      const h=bytes[k+6],w=bytes[k+4],d=bytes[k+5],base=ground(x,z);
      const kind=strideBytes===10?bytes[k+8]:facadeKind(false,w*d,h);
      const code=strideBytes===10?bytes[k+9]:255;
      const roof=code===255?undefined:{type:(code>>6) as 0|1|2,rh:(code&63)*.25};
      const pitched=roof?roof.type>0:(kind&3)===0;
      const batch=roofs[Number(pitched)],angle=bytes[k+7]*Math.PI/256;
      const b={x,z,w,d,h,kind,angle,ground:0,roof};
      batch.houses.push({b,y:base,seed:(u*71.31+v*13.17)%1});
      batch.slots.push(Math.min(15,Math.floor(v*16))*16+Math.min(15,Math.floor(u*16)));
      if(collider){
        colliderBoxes.push({...b,ground:base});
        if(x<minBX)minBX=x;if(x>maxBX)maxBX=x;
        if(z<minBZ)minBZ=z;if(z>maxBZ)maxBZ=z;
      }
      if((i&255)===255){
        const elapsed=performance.now()-sliceStart;
        if(!hasFrameBudget(elapsed)){await yieldFrameWork(elapsed);sliceStart=performance.now();if(!wanted.has(t.key))return;}
      }
    }
    const mask=new THREE.DataTexture(new Uint8Array(256),16,16,THREE.RedFormat);
    mask.minFilter=mask.magFilter=THREE.NearestFilter;
    const batch:Batch={group:new THREE.Group(),batches:[],mask};
    batch.group.name='regional-neighborhood-'+t.key;
    try{
      for(const [i,{houses,slots}] of roofs.entries()){
        if(!houses.length)continue;
        const pitched=i===1;
        const mesh=await residentHouseBatch(env,houses,pitched,slots,mask,activeBox);
        batch.group.add(mesh);batch.batches.push({mesh,count:houses.length});
        if(!wanted.has(t.key)){dispose(batch);return;}
        // Always warm via prepare(): if earlier neighborhood batches were disposed, Three may have evicted the cached program.
        await prepare(mesh);
        const farLod = mesh.userData.farLod as FarLodHandle | undefined;
        if (farLod) {
          farLod.setFar(true);
          await prepare(mesh);
          farLod.setFar(false);
        }
      }
      if(!wanted.has(t.key)){dispose(batch);return;}
      maskFor(t,mask);
      if(uploadModel)await uploadModel(batch.group,()=>wanted.has(t.key));
      if(!wanted.has(t.key)){dispose(batch);return;}
      freezeStaticObject(batch.group);
      culler?.register(batch.group);
      scene.add(batch.group);loaded.set(t.key,batch);
      if(collider && colliderBoxes.length){
        collider.registerBoxGridSource('rn-'+t.key,[minBX-64,minBZ-64,maxBX+64,maxBZ+64],colliderBoxes,[],ground,{absoluteBase:true});
      }
    }catch(error){dispose(batch);throw error;}
  }
  function setNear(keys:Set<string>){
    near=keys;
    for(const [key,b] of loaded){const t=wanted.get(key);if(t)maskFor(t,b.mask);}
  }
  function startTile(t:Tile):Promise<void>{
    if(loaded.has(t.key))return Promise.resolve();
    const existing=pendingJobs.get(t.key);
    if(existing)return existing;
    pending.add(t.key);
    const job=create(t).catch(error=>{retry.set(t.key,performance.now()/1000+15);console.warn('Distant neighborhood unavailable',t.key,error);})
      .finally(()=>{pending.delete(t.key);pendingJobs.delete(t.key);});
    pendingJobs.set(t.key,job);
    return job;
  }
  const defaultBudget=regionalBudgetForTier(lite?0:2);
  function planWanted(x:number,z:number,dirX:number,dirZ:number,detail:Box|null,eye:{x:number;z:number},budget:RegionalQualityBudget){
    activeBox.value.set(...(detail??[1,1,0,0] as Box));
    const [tx,ty]=tileXY(ORIGIN.lon+x/M_PER_DEG_LON,ORIGIN.lat-z/M_PER_DEG_LAT,12);
    const [ex,ey]=tileXY(ORIGIN.lon+eye.x/M_PER_DEG_LON,ORIGIN.lat-eye.z/M_PER_DEG_LAT,12);
    const maxRadius=budget.neighborhoodRadius;
    const hideRadius=maxRadius+.9;
    const heading=Math.atan2(dirX,-dirZ),signature=[Math.floor(tx*4),Math.floor(ty*4),Math.round(heading*5),Math.floor(ex*4),Math.floor(ey*4),budget.tier,maxRadius].join('/');
    if(signature!==previous){
      previous=signature;
      const jobs:{t:Tile;score:number}[]=[];
      const span=Math.ceil(maxRadius);
      for(let j=-span;j<=span;j++)for(let i=-span;i<=span;i++){
        const a=Math.floor(tx)+i,b=Math.floor(ty)+j,key=district(a,b);
        if(!tiles[key])continue;
        const dx=a+.5-tx,dz=b+.5-ty,distance=Math.hypot(dx,dz);
        const forward=(dx*dirX+dz*dirZ)/Math.max(.01,distance);
        // Only cull tiles strictly behind the camera beyond 1.8 tiles so wide-angle edges stay isotropic.
        if(distance>maxRadius || (distance>1.8 && forward<-.15))continue;
        jobs.push({t:{key,x:a,y:b},score:distance*(1-.4*Math.max(0,forward))});
      }
      const previousWanted=wanted;
      wanted=new Map(jobs.sort((a,b)=>a.score-b.score).map(({t})=>[t.key,t]));
      for(const [key,b] of loaded)if(!wanted.has(key)){
        const [a,row]=key.split('/').map(Number);
        if((tx!==ex||ty!==ey) && previousWanted.has(key) && Math.hypot(a+.5-ex,row+.5-ey)<maxRadius){
          wanted.set(key,previousWanted.get(key)!);continue;
        }
        if(Math.hypot(a+.5-tx,row+.5-ty)<hideRadius){b.group.visible=false;continue;}
        collider?.unregisterSource('rn-'+key);
        culler?.unregister(b.group);
        scene.remove(b.group);dispose(b);loaded.delete(key);
      }
      for(const key of wanted.keys()){const b=loaded.get(key);if(b){b.group.visible=true;maskFor(wanted.get(key)!,b.mask);}}
    }
    return {tx,ty,ex,ey};
  }
  function update(x:number,z:number,dirX:number,dirZ:number,now:number,detail:Box|null,eye:{x:number;z:number},budget:RegionalQualityBudget=defaultBudget){
    if(now<next)return;
    next=now+.18;
    const {tx,ty,ex,ey}=planWanted(x,z,dirX,dirZ,detail,eye,budget);
    const farTileDist=buildingLodBudgetForTier(budget.tier).neighborhoodFarTiles;
    for(const t of wanted.values()){
      const batch=loaded.get(t.key);
      if(!batch)continue;
      const distance=Math.max(0,Math.min(Math.hypot(t.x+.5-ex,t.y+.5-ey),Math.hypot(t.x+.5-tx,t.y+.5-ty))-.65);
      for(const {mesh,count} of batch.batches){
        mesh.geometry.instanceCount=Math.max(1,Math.ceil(count/(1+distance*distance*budget.neighborhoodFalloff)));
        const farLod=mesh.userData.farLod as FarLodHandle|undefined;
        if(farLod){
          const threshold=farLod.isFar?farTileDist*0.85:farTileDist;
          farLod.setFar(distance>threshold);
          mesh.geometry.instanceCount=Math.max(1,Math.ceil(count/(1+distance*distance*budget.neighborhoodFalloff)));
        }
      }
    }
    for(const t of wanted.values()){
      if(pending.size>=budget.buildingConcurrency)break;
      if(loaded.has(t.key)||pending.has(t.key)||(retry.get(t.key)??0)>now)continue;
      void startTile(t);
    }
  }
  async function preload(
    x:number,
    z:number,
    dirX:number,
    dirZ:number,
    detail:Box|null,
    eye:{x:number;z:number},
    budget:RegionalQualityBudget=defaultBudget,
    maxTiles=4,
  ):Promise<void>{
    planWanted(x,z,dirX,dirZ,detail,eye,budget);
    const targets=[...wanted.values()].slice(0,maxTiles);
    await Promise.allSettled(targets.map(t=>startTile(t)));
  }
  function clear(){
    previous='';
    next=0;
    wanted.clear();
    for(const [key,b] of loaded){
      collider?.unregisterSource('rn-'+key);
      culler?.unregister(b.group);
      scene.remove(b.group);
      dispose(b);
    }
    loaded.clear();
  }
  return {update,setNear,preload,clear};
}
