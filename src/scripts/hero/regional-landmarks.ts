import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {MeshoptDecoder} from 'three/addons/libs/meshopt_decoder.module.js';
import {inRing, type Point, type Ring} from '../kansai/coordinates';
import {landmarkClearings} from './landmark-clearings';
import {json} from '../kansai/sources';
import {toLocal} from './geo';
import type {Env} from './env';
import {SURVEY_DISTRICTS,surveyFacadeMaterial} from './survey-facade';
import {prepareLandmarkNight} from './landmark-night';
import {freezeStaticObject} from './static-scene';
import {getSharedKtx2Loader} from './ktx2-textures';
import type {BuildingColliderWorld} from './building-collider';
import {extractMeshVoxelColliders} from './mesh-collider-extract';

interface Record {id:string;lon:number;lat:number;file:string;rings:Ring[];approaches?:Ring[]}
// These structures already use Kyoto's bespoke materials or its station cutout.
const kyoto=new Set(['station-district','kyotoTower','toji','tojiKondo','tojiKodo','tojiJikido','yasaka','kiyomizu',
  'heianTorii','heianShrine','goldenPavilion','shishinden','ryoanji','kiyomizuHall','togetsukyo','imperial-palace','nijo-castle','byodoin','inari']);

function dispose(group:THREE.Object3D){
  const geometry=new Set<THREE.BufferGeometry>(),materials=new Set<THREE.Material>(),textures=new Set<THREE.Texture>();
  group.traverse(obj=>{
    if(!(obj instanceof THREE.Mesh))return;
    geometry.add(obj.geometry);
    for(const m of Array.isArray(obj.material)?obj.material:[obj.material])materials.add(m);
  });
  for(const g of geometry)g.dispose();
  for(const m of materials){
    for(const value of Object.values(m))if(value instanceof THREE.Texture && !value.userData?.sharedFallback)textures.add(value);
    if(m instanceof THREE.ShaderMaterial)for(const u of Object.values(m.uniforms))if(u.value instanceof THREE.Texture && !u.value.userData?.sharedFallback)textures.add(u.value);
    m.dispose();
  }
  const images=new Set<ImageBitmap>();
  for(const t of textures){
    if(typeof ImageBitmap!=='undefined' && t.image instanceof ImageBitmap)images.add(t.image);
    t.dispose();
  }
  for(const image of images)image.close();
}

/** Replace glTF materials on PLATEAU districts that need facades for their untextured walls. */
function useSurveyFacades(model:THREE.Object3D,env:Env,groundY:number){
  const made=new Map<THREE.Material,THREE.ShaderMaterial>();
  model.traverse(obj=>{
    if(!(obj instanceof THREE.Mesh)||!(obj.material instanceof THREE.MeshStandardMaterial))return;
    const source=obj.material;
    let material=made.get(source);
    if(!material){material=surveyFacadeMaterial(source,env,groundY);made.set(source,material);}
    obj.material=material;
  });
  for(const source of made.keys())source.dispose();
}

export async function regionalLandmarks(scene:THREE.Scene,env:Env,_lights:{sun:THREE.DirectionalLight;sky:THREE.HemisphereLight},ground:(x:number,z:number)=>number,prepare:(model:THREE.Object3D)=>Promise<unknown>,uploadModel?:(model:THREE.Object3D,current:()=>boolean)=>Promise<void>,collider?:BuildingColliderWorld){
  const catalogue=await json<Record[]>('landmarks/index.json');
  const excludesTree=landmarkClearings(catalogue.filter(r=>r.approaches?.length));
  const rows=catalogue.filter(row=>!kyoto.has(row.id)).map(row=>({...row,...toLocal(row.lat,row.lon),group:null as THREE.Object3D|null,
    distance:Infinity,request:null as AbortController|null,retry:0}));
  const loader=new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const ktx2=getSharedKtx2Loader();
  if(ktx2)loader.setKTX2Loader(ktx2);
  let revision=0,next=0;

  async function load(r:typeof rows[number],request:AbortController){
    let model:THREE.Object3D|undefined;
    try{
      const response=await fetch(r.file,{signal:request.signal});
      if(!response.ok)throw new Error(r.file+' '+response.status);
      const bytes=await response.arrayBuffer();
      if(request.signal.aborted)return;
      model=(await loader.parseAsync(bytes,THREE.LoaderUtils.extractUrlBase(r.file))).scene;
      if(request.signal.aborted)return;
      if(SURVEY_DISTRICTS.has(r.id))useSurveyFacades(model,env,ground(r.x,r.z));
      else prepareLandmarkNight(model,r.id,env,ground(r.x,r.z));
      model.position.set(r.x,ground(r.x,r.z),r.z);
      await prepare(model);
      if(request.signal.aborted)return;
      if(uploadModel)await uploadModel(model,()=>!request.signal.aborted);
      if(request.signal.aborted)return;
      model.name=r.id;
      if(collider){
        collider.registerPrimitiveSource('rl-'+r.id,extractMeshVoxelColliders(model,{cellXZ:6,cellY:6}));
      }
      freezeStaticObject(model);
      scene.add(model);r.group=model;revision++;
    }catch(error){
      if(!request.signal.aborted){
        r.retry=performance.now()/1000+20;
        console.warn('Landmark model unavailable',r.id,error);
      }
    }finally{
      if(model && model!==r.group)dispose(model);
      if(r.request===request)r.request=null;
    }
  }
  function update(x:number,z:number,now:number){
    if(now<next)return;
    next=now+.2;
    let pending=0;
    for(const r of rows){
      r.distance=Math.hypot(r.x-x,r.z-z);
      if(r.distance>6200){
        r.request?.abort();r.request=null;
        if(r.group){collider?.unregisterSource('rl-'+r.id);scene.remove(r.group);dispose(r.group);r.group=null;revision++;}
      }
      if(r.request)pending++;
    }
    for(const r of rows.sort((a,b)=>a.distance-b.distance)){
      if(pending>=2 || r.distance>4800)break;
      if(r.group || r.request || r.retry>now)continue;
      r.request=new AbortController();pending++;
      void load(r,r.request);
    }
  }
  const siteAt=(p:Point)=>rows.find(r=>Math.abs(r.lon-p[0])<.008 && Math.abs(r.lat-p[1])<.007 && r.rings.some(ring=>inRing(p,ring)));
  return {update,excludesTree,siteAt,get revision(){return revision;},contains(p:Point){
    return rows.some(r=>r.group && Math.abs(r.lon-p[0])<.008 && Math.abs(r.lat-p[1])<.007 && r.rings.some(ring=>inRing(p,ring)));
  }};
}
