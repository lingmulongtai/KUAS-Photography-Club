import {BUILDING_FS,aviationBeaconMaterial,aviationBeaconPoints,buildCityAsync,createBuildingAerialUniforms,prepareCityMaterials,updateBuildingAerialUniforms,type BuildingAerialUniforms,type CityLodOptions} from './buildings';
import type {BoxBuilding,PolyBuilding} from './buildings-data';
import {regionalNeighborhoods} from './regional-neighborhoods';
import * as THREE from 'three';
import {lonLat, tileMetresPerDegree, tileXY, type Point} from '../kansai/coordinates';
import {tileQueue} from '../kansai/tile-queue';
import type {CompiledTile} from '../kansai/tile-compiler';
import {buildSacredGeometry,sacredMaterial} from '../kansai/sacred-models';
import {DEFAULT_FOCAL_PIXELS,buildingLodBudgetForTier,selectSacredFarLod} from './building-lod';
import {boundaryUniforms,clipCityMaterial,HOME_BOUNDARY} from './regional-boundary';
import {regionalLandmarks} from './regional-landmarks';
import {skylineReader} from './regional-skyline';
import type {Skyline} from './regional-skyline-data';
import {json} from '../kansai/sources';
import {SHADOW_LAYER} from './shadow';
import {ENV_GLSL,SHADOW_GLSL,type Env} from './env';
import {SURFACE_WEATHER_GLSL,VALLEY_MIST_GLSL} from './valley-mist-glsl';
import {M_PER_DEG_LAT, M_PER_DEG_LON, ORIGIN, toLocal, type Box} from './geo';
import {regionalBudgetForTier,type RegionalQualityBudget} from './adaptive-quality';
import {inOsakaLandmarkMask} from './osaka-landmarks';
import {inAirportBuildingMask} from './airports-data';
import {releaseGeometryOnUpload,releaseObjectGeometriesOnUpload} from './geometry-memory.ts';
import {freezeStaticObject,type StaticGroupCuller} from './static-scene';
import type {BuildingColliderWorld,ColliderPrimitive} from './building-collider';
import {extractSurveyedStreetColliders,sacredBuildingColliders} from './mesh-collider-extract';

type Ground=(x:number,z:number)=>number;
type Layer={x:number;y:number;zoom:number;distance:number};
const key=(t:Layer)=>t.zoom+'/'+t.x+'/'+t.y;

function sampleTile(x:number,y:number,ground:Ground){
  const [west,north]=lonLat(x,y,16),[east,south]=lonLat(x+1,y+1,16);
  const grid=new Float64Array(13*13);
  for(let j=0;j<=12;j++)for(let i=0;i<=12;i++){
    const p=toLocal(south+(north-south)*j/12,west+(east-west)*i/12);
    grid[j*13+i]=ground(p.x,p.z);
  }
  return grid;
}

type Boundary=Awaited<ReturnType<typeof boundaryUniforms>>;
type Architecture=Awaited<ReturnType<typeof regionalLandmarks>>;
type Eye={x:number;y:number;z:number};
type ScheduleDetail=(distance:number,build:()=>void)=>void;
type Entry={mesh:THREE.Object3D|null;cityMaterials?:THREE.Material[];colliders?:ColliderPrimitive[];mask?:(near:ReadonlySet<string>)=>void;dispose?:()=>void;lod?:(eye:Eye,schedule:ScheduleDetail,options?:CityLodOptions)=>boolean};

function streetMaterial(env:Env,boundary:Boundary){
  return new THREE.ShaderMaterial({
    uniforms:{...env,...boundary},
    vertexShader:`
      attribute vec4 surface;
      varying vec3 vWorld,vNormal,vColor;
      void main(){
        vWorld=(modelMatrix*vec4(position,1.)).xyz;
        vNormal=mat3(modelMatrix)*normal;vColor=surface.rgb;
        gl_Position=projectionMatrix*viewMatrix*vec4(vWorld,1.);
      }`,
    fragmentShader:`${ENV_GLSL} ${SHADOW_GLSL} ${VALLEY_MIST_GLSL} ${SURFACE_WEATHER_GLSL} ${HOME_BOUNDARY}
      varying vec3 vWorld,vNormal,vColor;
      void main(){
        // Compute screen-space derivatives and sun shadow in uniform control flow before discard.
        vec3 n=normalize(vNormal);
        float sh=sunShadow(vWorld,n);
        float fp=max(length(dFdx(vWorld.xz)),length(dFdy(vWorld.xz)));
        // Allow bridges, viaducts and piers crossing Osaka Bay harbors and Lake Biwa (where land owner == 0)
        // so coastal bay spans are never sawtooth-clipped at the shoreline raster edge.
        bool inKansaiWater=(vWorld.x>-76000. && vWorld.x<-18000. && vWorld.z>27000. && vWorld.z<68000.)
                        || (vWorld.x>8000. && vWorld.x<48000. && vWorld.z>-42000. && vWorld.z<8000.);
        if(owner(vWorld.xz)==0 && !inKansaiWater)discard;
        vec3 baseAlb=pow(max(vColor,vec3(1e-6)),vec3(2.2));
        float snowCov=uSnow>.001&&uSnowLatScale>.001?snowCoverAt(n,vWorld,0.):0.;
        vec3 surfAlb=snowCov>.01?snowMixAlbedo(baseAlb,vWorld,snowCov):baseAlb;
        vec3 color=shade(surfAlb,n,vWorld,sh);
        if(snowCov>.01)color=applySnowShading(color,n,vWorld,sh,snowCov);
        if(uWetness>.004)color=applySurfaceRainWeather(color,baseAlb,n,vWorld,sh,snowCov);
        vec3 emit=vec3(0.);
        float roadNight=smoothstep(.52,.86,uCity);
        if(roadNight>.001 && n.y>.5){
          // Continuous organic warm streetlamp radiance along Uji outskirts, Otsu, Seta, Kusatsu,
          // Osaka/Kobe viaducts, and waterfront promenades (zero Cartesian dot grids, gated to twilight/night).
          vec2 p=vWorld.xz;
          float dist=length(vWorld-cameraPosition);
          vec2 warp=vec2(vnoise(p*.011+1.7),vnoise(p*.011-3.9))-.5;
          float soft=.42+.58*vnoise(p*.024+warp*1.4);
          soft=mix(soft,.68,smoothstep(4.,18.,fp));
          float farGlow=smoothstep(700.,3600.,dist);
          float roadBright=smoothstep(.16,.38,dot(vColor,vec3(.2126,.7152,.0722)));
          vec3 lampCol=mix(vec3(1.,.68,.36),vec3(1.,.84,.62),clamp(.35*soft+.45*roadBright,0.,1.));
          emit=lampCol*(.018+.048*soft+farGlow*(.024+.028*roadBright))*roadNight*cityLightShimmer(vWorld);
        }
        gl_FragColor=vec4(applyValleyMistEmit(applyHaze(color,emit,vWorld),emit,vWorld),1.);
      }`});
}

/** Surveyed setbacks, courtyards and irregular ridges retain their triangles. Feed them
 * the same wall coordinates, class, roof roles and window shader as a Kyoto polygon. */
function surveyedMaterial(env:Env,boundary:Boundary,aerial:BuildingAerialUniforms=createBuildingAerialUniforms()){
  const mat = clipCityMaterial(new THREE.ShaderMaterial({uniforms:{...env,...aerial},fragmentShader:BUILDING_FS,vertexShader:`
    attribute vec4 surface;
    attribute vec3 identity;
    varying vec3 vWorld,vNormal;
    varying vec2 vWall;
    flat varying vec4 vInfo;
    void main(){
      vWorld=(modelMatrix*vec4(position,1.)).xyz;
      vNormal=normalize(mat3(modelMatrix)*normal);
      bool roof=surface.a>.9;
      vWall=roof?vWorld.xz:uv;
      vInfo=vec4(identity.x,identity.y/65535.,identity.z*.25,roof?(vNormal.y<.998?1.:3.):0.);
      gl_Position=projectionMatrix*viewMatrix*vec4(vWorld,1.);
    }`}),boundary);
  mat.customProgramCacheKey = () => 'regional-surveyed-building';
  return mat;
}

/** Zero-network warmup proxy for regional surveyed-building shaders on no-KHR devices. */
export function createRegionalCityWarmupMesh(env:Env):{
  mesh:THREE.Mesh;
  material:THREE.Material;
  disposeGeometry:()=>void;
}{
  const dummy = new THREE.DataTexture(new Uint8Array([0,0,0,0]),1,1);
  dummy.needsUpdate = true;
  const dummyBoundary = {
    coarse: { value: dummy },
    districts: { value: dummy },
    edges: { value: dummy },
    islets: { value: dummy },
  } as unknown as Boundary;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute([0,1,0, 0,1,0, 0,1,0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0,0, 1,0, 0,1], 2));
  geo.setAttribute('surface', new THREE.Float32BufferAttribute([1,1,1,1, 1,1,1,1, 1,1,1,1], 4));
  geo.setAttribute('identity', new THREE.Float32BufferAttribute([0,0,0, 0,0,0, 0,0,0], 3));
  const material = surveyedMaterial(env, dummyBoundary);
  return { mesh: new THREE.Mesh(geo, material), material, disposeGeometry: () => geo.dispose() };
}

function createStreetMask(
  geometry: THREE.BufferGeometry,
  locations: readonly Point[],
  ids: ArrayLike<number>,
  buildings: number,
  contains: (p: Point) => boolean,
) {
  let masked: string | undefined;
  return () => {
    const hidden = new Set(locations.flatMap((p, i) => contains(p) ? [i + 1] : []));
    const signature = [...hidden].join(',');
    if (masked === signature) return;
    masked = signature;
    let visible = buildings;
    geometry.clearGroups();
    if (!hidden.size) geometry.setIndex(null);
    else {
      const indices: number[] = [];
      for (let i = 0; i < buildings; i++) if (!hidden.has(ids[i])) indices.push(i);
      visible = indices.length;
      for (let i = buildings; i < ids.length; i++) indices.push(i);
      geometry.setIndex(indices);
    }
    if (visible) geometry.addGroup(0, visible, 0);
    if (ids.length > buildings) geometry.addGroup(visible, ids.length - buildings, 1);
  };
}

function streetMesh(tile:CompiledTile,materials:THREE.Material[],contains:(p:Point)=>boolean) {
  const g=tile.geometry;
  if(!g)return null;
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(g.positions instanceof Float32Array?g.positions:new Float32Array(g.positions),3));
  geometry.setAttribute('normal',new THREE.BufferAttribute(g.normals,3));
  geometry.setAttribute('uv',new THREE.BufferAttribute(g.uv,2));
  geometry.setAttribute('surface',new THREE.BufferAttribute(g.colors,4,true));
  const identity=new Uint16Array(g.ids.length*3);
  let buildings=0;
  // The compiler appends the ground after all building meshes.
  while(buildings<g.ids.length && g.ids[buildings]){
    identity.set(tile.facades![g.ids[buildings]-1],buildings*3);buildings++;
  }
  geometry.setAttribute('identity',new THREE.BufferAttribute(identity,3));
  releaseGeometryOnUpload(geometry, { keep: ['index'] });
  const mesh=new THREE.Mesh(geometry,materials);
  const [mx,my]=tileMetresPerDegree(tile.center[1]),p=toLocal(tile.center[1],tile.center[0]);
  mesh.rotation.x=-Math.PI/2;
  mesh.scale.set(M_PER_DEG_LON/mx,M_PER_DEG_LAT/my,1);
  mesh.position.set(p.x,0,p.z);
  mesh.name='regional-streets';
  // Keep only `locations` and `ids` inside the mask closure so `tile.geometry` vertex arrays
  // can be garbage collected once `releaseGeometryOnUpload` drops the BufferAttribute arrays.
  const mask=createStreetMask(geometry,tile.locations,g.ids,buildings,contains);
  mask();
  return {mesh,mask};
}

async function nearMesh(tile:CompiledTile,materials:THREE.Material[],sacredMat:THREE.Material,env:Env,boundary:Boundary,ground:Ground,
  architecture:Architecture,lite:boolean,disableDetailStore:boolean,current:()=>boolean,aerial:BuildingAerialUniforms):Promise<Entry|null>{
  const maskedPoint=(p:Point)=>{
    if(architecture.contains(p))return true;
    const lp=toLocal(p[1],p[0]);
    return inOsakaLandmarkMask(lp.x,lp.z)||inAirportBuildingMask(lp.x,lp.z);
  };
  const colliders:ColliderPrimitive[]=[];
  if(tile.geometry){
    colliders.push(...extractSurveyedStreetColliders(tile));
  }
  const group=new THREE.Group(),street=streetMesh(tile,materials,maskedPoint);
  if(street){group.add(street.mesh);street.mesh.layers.enable(SHADOW_LAYER);}
  type Site=ReturnType<Architecture['siteAt']>;
  const sites=new Map<Site,{boxes:BoxBuilding[];polys:PolyBuilding[]}>();
  for(const b of tile.city??[]){
    const isBox='x' in b;
    const x=isBox?b.x:b.ring[0],z=isBox?b.z:b.ring[1];
    let cx=x,cz=z;
    if(!isBox){
      let west=x,east=x,north=z,south=z;
      for(let i=2;i<b.ring.length;i+=2){
        west=Math.min(west,b.ring[i]);east=Math.max(east,b.ring[i]);
        north=Math.min(north,b.ring[i+1]);south=Math.max(south,b.ring[i+1]);
      }
      cx=(west+east)*.5;cz=(north+south)*.5;
    }
    if(inOsakaLandmarkMask(cx,cz)||inAirportBuildingMask(cx,cz))continue;
    const site=architecture.siteAt([ORIGIN.lon+cx/M_PER_DEG_LON,ORIGIN.lat-cz/M_PER_DEG_LAT]);
    let data=sites.get(site);
    if(!data){data={boxes:[],polys:[]};sites.set(site,data);}
    const absBase=b.ground;
    if(isBox){
      const ridge=b.roof?(b.roof.type>0?b.roof.rh*.5:b.roof.rh):0;
      colliders.push({kind:'obb',x:b.x,z:b.z,hx:b.w*.5,hz:b.d*.5,angle:b.angle,yBase:absBase-1.5,yTop:absBase+b.h+ridge});
    }else{
      colliders.push({kind:'poly',ring:b.ring,yBase:absBase-1.5,yTop:absBase+b.h});
    }
    b.ground-=ground(x,z);
    if(isBox)data.boxes.push(b);else data.polys.push(b);
  }
  const sacredBySite=new Map<Site,NonNullable<CompiledTile['sacred']>>();
  for(const s of tile.sacred??[]){
    const lp=toLocal(s.lat,s.lon);
    if(inOsakaLandmarkMask(lp.x,lp.z)||inAirportBuildingMask(lp.x,lp.z))continue;
    const site=architecture.siteAt([s.lon,s.lat]);
    let list=sacredBySite.get(site);
    if(!list){list=[];sacredBySite.set(site,list);}
    list.push(s);
  }
  for(const list of sacredBySite.values()){
    colliders.push(...sacredBuildingColliders(list,ground));
  }
  const sacredMeshes:{site:Site;near:THREE.Mesh;far:THREE.Mesh|null;x:number;y:number;z:number;isFar:boolean}[]=[];
  for(const [site,list] of sacredBySite){
    const geo=buildSacredGeometry(list,ground,'full');
    if(!geo)continue;
    releaseGeometryOnUpload(geo, { skipBounds: true });
    const near=new THREE.Mesh(geo,sacredMat);
    near.name='regional-sacred-buildings';
    near.layers.enable(SHADOW_LAYER);
    const farGeo=buildSacredGeometry(list,ground,'far');
    let far:THREE.Mesh|null=null;
    if(farGeo){
      releaseGeometryOnUpload(farGeo, { skipBounds: true });
      far=new THREE.Mesh(farGeo,sacredMat);
      far.name='regional-sacred-buildings-far';
      far.layers.enable(SHADOW_LAYER);
      far.visible=false;
      group.add(far);
    }
    group.add(near);
    const c=geo.boundingSphere!.center;
    sacredMeshes.push({site,near,far,x:c.x,y:c.y,z:c.z,isFar:false});
  }
  const cities:{site:Site;city:NonNullable<Awaited<ReturnType<typeof buildCityAsync>>>}[]=[];
  const dispose=()=>{
    street?.mesh.geometry.dispose();
    for(const {near,far} of sacredMeshes){near.geometry.dispose();far?.geometry.dispose();}
    for(const {city} of cities)city.dispose();
  };
  try{
    const skipDetails=disableDetailStore ? ()=>true : ()=>false;
    for(const [site,data] of sites){
      const city=await buildCityAsync(env,{height:ground},data,()=>true,lite ? .6 : 1,current,skipDetails,undefined,undefined,false,aerial);
      if(!city){dispose();return null;}
      releaseObjectGeometriesOnUpload(city.group);
      cities.push({site,city});
      for(const mat of city.materials)clipCityMaterial(mat,boundary);
      city.group.traverse(o=>{if(o.userData.depthMaterial)o.layers.enable(SHADOW_LAYER);});
      city.group.name='regional-kyoto-buildings';
      group.add(city.group);
    }
    const mask=()=>{
      street?.mask();
      for(const {site,city} of cities)city.group.visible=!site?.group;
      for(const s of sacredMeshes){
        const show=!s.site?.group;
        s.near.visible=show && !s.isFar;
        if(s.far)s.far.visible=show && s.isFar;
      }
    };
    mask();
    return group.children.length?{mesh:group,cityMaterials:cities[0]?.city.materials,colliders,mask,dispose,lod:(eye,schedule,options)=>{
      let changed=false;
      for(const {city} of cities)if(city.group.visible)changed=city.updateLod(eye,0,schedule,options)||changed;
      if(sacredMeshes.length){
        const budget=buildingLodBudgetForTier(options?.tier??4);
        const focal=options?.focalPixels??DEFAULT_FOCAL_PIXELS;
        const alt=Math.max(0,eye.y-(options?.groundY??ground(eye.x,eye.z)));
        for(const s of sacredMeshes){
          if(!s.far || s.site?.group)continue;
          const dist3d=Math.hypot(s.x-eye.x,s.y-eye.y,s.z-eye.z);
          const nextFar=selectSacredFarLod(s.isFar,dist3d,alt,focal,budget);
          if(nextFar===s.isFar)continue;
          s.isFar=nextFar;
          s.near.visible=!nextFar;
          s.far.visible=nextFar;
          changed=true;
        }
      }
      return changed;
    }}:null;
  }catch(error){dispose();throw error;}
}

function skylineMesh(g:Skyline,material:THREE.Material,beaconMat:THREE.ShaderMaterial){
  const {center,bounds,ranges}=g;
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(g.positions,3));
  geometry.setAttribute('normal',new THREE.BufferAttribute(g.normals,3));
  geometry.setAttribute('uv',new THREE.BufferAttribute(g.uv,2));
  geometry.setAttribute('surface',new THREE.BufferAttribute(g.colors,4,true));
  geometry.setAttribute('identity',new THREE.BufferAttribute(g.identity,3));
  const mesh=new THREE.Mesh(geometry,material);
  mesh.rotation.x=-Math.PI/2;
  mesh.position.set(center.x,0,center.z);
  mesh.name='regional-skyline';
  geometry.boundingSphere=new THREE.Box3(new THREE.Vector3(bounds[0],bounds[1],bounds[2]),
    new THREE.Vector3(bounds[3],bounds[4],bounds[5])).getBoundingSphere(new THREE.Sphere());
  releaseGeometryOnUpload(geometry, { keep: ['index'], skipBounds: true });
  const beacons=aviationBeaconPoints(g.beaconPos,g.beaconMeta,beaconMat);
  if(beacons){releaseGeometryOnUpload(beacons.geometry);mesh.add(beacons);}
  const children=[...new Set(ranges.map(r=>r.tile))];
  let signature='';
  const indices=new Uint32Array(g.positions.length/3);
  const index=new THREE.BufferAttribute(indices,1).setUsage(THREE.DynamicDrawUsage);
  const mask=(near:ReadonlySet<string>)=>{
    const next=children.filter(k=>near.has(k)).join(',');
    if(next===signature)return;
    signature=next;
    if(!next){geometry.setIndex(null);geometry.setDrawRange(0,Infinity);return;}
    geometry.setIndex(index);
    let count=0;
    for(const range of ranges)if(!near.has(range.tile)){
      for(let i=range.start;i<range.start+range.count;i++)indices[count++]=i;
    }
    index.needsUpdate=true;
    geometry.setDrawRange(0,count);
  };
  const colliders:ColliderPrimitive[]=[];
  if(g.colliderMeta?.length && g.colliderCoords?.length){
    let offset=0;
    for(let i=0;i<g.colliderMeta.length;i+=3){
      const verts=g.colliderMeta[i];
      const yBase=g.colliderMeta[i+1];
      const yTop=g.colliderMeta[i+2];
      const len=verts*2;
      if(verts>=3 && offset+len<=g.colliderCoords.length){
        colliders.push({kind:'poly',ring:g.colliderCoords.subarray(offset,offset+len),yBase,yTop});
      }
      offset+=len;
    }
  }
  return {mesh,colliders,mask,dispose:()=>{geometry.dispose();beacons?.geometry.dispose();}};
}

export async function regionalCity(scene:THREE.Scene,env:Env,lights:{sun:THREE.DirectionalLight;sky:THREE.HemisphereLight},ground:Ground,legacy:Box[],lite:boolean,prepare:(model:THREE.Object3D)=>Promise<unknown>,invalidateShadow:()=>void,uploadModel?:(model:THREE.Object3D,current:()=>boolean)=>Promise<void>,culler?:StaticGroupCuller,collider?:BuildingColliderWorld){
  const [{tiles},{prefectures},architecture,boundary,neighborhoods]=await Promise.all([
    json<{tiles:string[]}>('skyline/index.json'),
    json<{prefectures:Record<string,string[]>}>('network/index.json'),
    regionalLandmarks(scene,env,lights,ground,prepare,uploadModel,collider),boundaryUniforms(),regionalNeighborhoods(scene,env,ground,lite,prepare,uploadModel,culler,collider),
  ]);
  const skyline=new Set(tiles),packs=new Set(Object.values(prefectures).flat());
  const readSkyline=skylineReader(ground);
  const aerialUniforms=createBuildingAerialUniforms();
  const queue=tileQueue(false,'orthometric'),material=surveyedMaterial(env,boundary,aerialUniforms);
  const beaconMat=aviationBeaconMaterial(env);
  const streetMaterials=[material,streetMaterial(env,boundary)];
  const sacredMat=sacredMaterial(env,boundary);
  const warmStreetMaterials=[...streetMaterials,sacredMat];
  let shadowDirty=false,nextShadow=0;
  let streetReady:Promise<unknown>|undefined=prepareCityMaterials(warmStreetMaterials,prepare),cityReady:Promise<unknown>|undefined;

  const loaded=new Map<string,Entry>(),loading=new Set<string>(),loadingJobs=new Map<string,Promise<void>>(),retry=new Map<string,number>();
  let wanted=new Map<string,Layer>(),last='',next=0;
  let near=new Set<string>(),landmarkRevision=0;
  function remask(){
    near=new Set([...loaded].filter(([k,e])=>k.startsWith('16/') && e.mesh).map(([k])=>k));
    neighborhoods.setNear(near);
    for(const [id,entry] of loaded)if(id.startsWith('12/'))entry.mask?.(near);
  }
  const defaultBudget=regionalBudgetForTier(lite?0:2);
  let activeTier=defaultBudget.tier;
  let neighborhoodsDormant=true;
  const inLegacyUnion=(qx:number,qz:number)=>legacy.some(b=>qx>=b[0] && qx<=b[2] && qz>=b[1] && qz<=b[3]);
  const insideLegacyUnion=(qx:number,qz:number,margin:number)=>{
    if(!inLegacyUnion(qx,qz))return false;
    const diag=margin*0.7071;
    return inLegacyUnion(qx-margin,qz) && inLegacyUnion(qx+margin,qz)
      && inLegacyUnion(qx,qz-margin) && inLegacyUnion(qx,qz+margin)
      && inLegacyUnion(qx-diag,qz-diag) && inLegacyUnion(qx+diag,qz-diag)
      && inLegacyUnion(qx-diag,qz+diag) && inLegacyUnion(qx+diag,qz+diag);
  };
  const tileCoveredByLegacy=(a:{x:number;z:number},b:{x:number;z:number})=>{
    const mx=(a.x+b.x)*.5,mz=(a.z+b.z)*.5;
    return inLegacyUnion(a.x,a.z) && inLegacyUnion(b.x,a.z) && inLegacyUnion(a.x,b.z) && inLegacyUnion(b.x,b.z)
      && inLegacyUnion(mx,a.z) && inLegacyUnion(mx,b.z) && inLegacyUnion(a.x,mz) && inLegacyUnion(b.x,mz)
      && inLegacyUnion(mx,mz);
  };
  function plan(px:number,pz:number,dirX:number,dirZ:number,eye:Eye,budget:RegionalQualityBudget){
    activeTier=budget.tier;
    const lo=ORIGIN.lon+px/M_PER_DEG_LON,la=ORIGIN.lat-pz/M_PER_DEG_LAT;
    const [tx16,ty16]=tileXY(lo,la,16);
    const [ex16,ey16]=tileXY(ORIGIN.lon+eye.x/M_PER_DEG_LON,ORIGIN.lat-eye.z/M_PER_DEG_LAT,16);
    const cx=Math.floor(tx16),cy=Math.floor(ty16),ex=Math.floor(ex16),ey=Math.floor(ey16);
    const heading=Math.round(Math.atan2(dirX,-dirZ)*4);
    const highAlt=eye.y>2000 && budget.tier>=1?1:0;
    const signature=[cx,cy,ex,ey,heading,budget.tier,highAlt].join('/');
    if(last===signature)return;
    last=signature;
    const jobs:Layer[]=[];
    // Scale the legacy-box skip margin to match detailRadius so approaching Yamashina/Otsu or
    // Uji/Joyo borders streams adjacent z16 regional buildings & streets before crossing the line,
    // while viewpoints inside the Kyoto/Kameoka union (including seams like Mt. Atago at x=-9470) stay dormant.
    const detailMargin=Math.max(1400,budget.detailRadius*540);
    const insideKyoto=insideLegacyUnion(px,pz,Math.min(detailMargin,1800));
    const forwardSkyExtra=highAlt?0.8:0;
    for(const zoom of insideKyoto?[]:[16,12]){
      const maxR=zoom===16?budget.detailRadius:budget.skylineRadius;
      const span=Math.ceil(maxR+(zoom===12?forwardSkyExtra:0));
      const [ftx,fty]=zoom===16?[tx16,ty16]:[tx16/16,ty16/16];
      const ax=Math.floor(ftx),ay=Math.floor(fty);
      for(let j=-span;j<=span;j++)for(let i=-span;i<=span;i++){
        const x=ax+i,y=ay+j;
        if(zoom===12 ? !skyline.has(x+'/'+y) : !packs.has((x>>4)+'/'+(y>>4)))continue;
        // Isotropic Euclidean circle, plus a modest forward-cone z12 skyline extension at high altitude
        // so Otsu, Seta, Kusatsu, and Moriyama skylines appear crisply from Kyoto/Kameoka overlooks.
        const dx=x+.5-ftx,dz=y+.5-fty,radial=Math.hypot(dx,dz);
        const forward=(dx*dirX+dz*dirZ)/Math.max(.01,radial);
        const limitR=zoom===12 && forwardSkyExtra>0 && forward>0.35
          ? maxR+forwardSkyExtra*Math.min(1,(forward-0.35)/0.45)
          : maxR;
        if(radial>limitR)continue;
        const [w,n]=lonLat(x,y,zoom),[e,s]=lonLat(x+1,y+1,zoom);
        const a=toLocal(n,w),b=toLocal(s,e);
        if(tileCoveredByLegacy(a,b))continue;
        // Load tiles straight ahead first while keeping the outer boundary smooth.
        jobs.push({x,y,zoom,distance:radial*(1-.35*Math.max(0,forward))+(zoom===12?2.2:0)});
      }
    }
    const previous=wanted;
    wanted=new Map(jobs.sort((a,b)=>a.distance-b.distance).map(t=>[key(t),t]));
    // Keep already-loaded tiles inside a slightly larger circular hysteresis band or around the departure eye.
    for(const [id,t] of previous){
      if(wanted.has(id) || !loaded.has(id))continue;
      const keepR=(t.zoom===16?budget.detailRadius+.75:budget.skylineRadius+forwardSkyExtra+.55);
      const [ftx,fty]=t.zoom===16?[tx16,ty16]:[tx16/16,ty16/16];
      const [fex,fey]=t.zoom===16?[ex16,ey16]:[ex16/16,ey16/16];
      if(Math.hypot(t.x+.5-ftx,t.y+.5-fty)<=keepR || Math.hypot(t.x+.5-fex,t.y+.5-fey)<=keepR)wanted.set(id,t);
    }
    for(const [id,entry] of loaded)if(!wanted.has(id)){
      collider?.unregisterSource('rc-'+id);
      if(entry.mesh){culler?.unregister(entry.mesh);scene.remove(entry.mesh);}
      if(id.startsWith('16/') && entry.mesh)shadowDirty=true;
      entry.dispose?.();
      loaded.delete(id);
    }
    for(const id of retry.keys())if(!wanted.has(id))retry.delete(id);
    remask();
  }
  function startTile(id:string,t:Layer):Promise<void>{
    if(loaded.has(id))return Promise.resolve();
    const existing=loadingJobs.get(id);
    if(existing)return existing;
    loading.add(id);
    const disableDetailStore=lite || activeTier<=1;
    const job=t.zoom===16?queue.compile(t.x,t.y,sampleTile(t.x,t.y,ground))
      .then(tile=>wanted.has(id)?nearMesh(tile,streetMaterials,sacredMat,env,boundary,ground,architecture,lite,disableDetailStore,()=>wanted.has(id),aerialUniforms):null):
      readSkyline({x:t.x,y:t.y,legacy},()=>wanted.has(id)).then(data=>data && wanted.has(id)?skylineMesh(data,material,beaconMat):null);
    const wrapped=job.then(async result=>{
      if(result?.mesh){
        if(t.zoom===16){
          await (streetReady??=prepareCityMaterials(warmStreetMaterials,prepare));
          if('cityMaterials' in result && result.cityMaterials)await (cityReady??=prepareCityMaterials(result.cityMaterials,prepare));
        }
        await prepare(result.mesh);
        if(uploadModel && wanted.has(id))await uploadModel(result.mesh,()=>wanted.has(id));
      }
      if(!wanted.has(id)){result?.dispose?.();return;}
      if(t.zoom===16 && result){result.mask?.(near);shadowDirty=true;}
      loaded.set(id,result??{mesh:null});
      if(result?.mesh){
        if(collider && result.colliders?.length){
          collider.registerPrimitiveSource('rc-'+id,result.colliders);
        }
        freezeStaticObject(result.mesh);
        culler?.register(result.mesh);
        scene.add(result.mesh);
        if(t.zoom===16)remask();else loaded.get(id)?.mask?.(near);
      }
    }).catch(error=>{if(!retry.has(id))console.warn('Regional buildings unavailable',id,error);retry.set(id,performance.now()/1000+20);})
      .finally(()=>{loading.delete(id);loadingJobs.delete(id);});
    loadingJobs.set(id,wrapped);
    return wrapped;
  }
  function update(x:number,z:number,dirX:number,dirZ:number,now:number,detail:Box|null,eye:Eye,budget:RegionalQualityBudget=defaultBudget,focalPixels=DEFAULT_FOCAL_PIXELS,dt=0,suppressDetails=false){
    activeTier=budget.tier;
    let pick: {distance:number;build?:()=>void}={distance:Infinity};
    const schedule:ScheduleDetail=(distance,build)=>{if(distance<pick.distance)pick={distance,build};};
    const lodOpts:CityLodOptions={tier:budget.tier,focalPixels,groundY:ground(eye.x,eye.z),dt};
    for(const entry of loaded.values())if(entry.lod?.(eye,schedule,lodOpts))shadowDirty=true;
    if(!suppressDetails)pick.build?.();
    if(shadowDirty && now>=nextShadow){invalidateShadow();shadowDirty=false;nextShadow=now+.25;}
    if(now<next)return;
    next=now+.09;
    architecture.update(eye.x,eye.z,now);
    const detailMargin=Math.max(1400,budget.detailRadius*540);
    const insideKyoto=insideLegacyUnion(x,z,Math.min(detailMargin,1800));
    if(!insideKyoto){
      neighborhoodsDormant=false;
      neighborhoods.update(x,z,dirX,dirZ,now,detail,eye,budget);
    }else if(!neighborhoodsDormant){
      neighborhoodsDormant=true;
      neighborhoods.clear();
    }
    if(landmarkRevision!==architecture.revision){
      landmarkRevision=architecture.revision;shadowDirty=true;
      for(const [id,entry] of loaded)if(id.startsWith('16/'))entry.mask?.(near);
    }
    plan(x,z,dirX,dirZ,eye,budget);
    for(const [id,t] of wanted){
      if(loading.size>=budget.buildingConcurrency)break;
      if(loaded.has(id)||loading.has(id)||(retry.get(id)??0)>now)continue;
      void startTile(id,t);
    }
  }
  /** Preload nearby z16 street/building tiles, z12 skyline, and residential roof batches before cutting to a region. */
  async function preloadArea(
    x:number,
    z:number,
    dirX:number,
    dirZ:number,
    detail:Box|null,
    eye:Eye,
    budget:RegionalQualityBudget=defaultBudget,
    opts?:{maxNearTiles?:number;maxSkylineTiles?:number;maxNeighborhoodTiles?:number;timeoutMs?:number;stillNeeded?:()=>boolean},
  ):Promise<void>{
    const maxNear=opts?.maxNearTiles??10;
    const maxSkyline=opts?.maxSkylineTiles??4;
    const maxNeighborhoods=opts?.maxNeighborhoodTiles??4;
    const timeoutMs=opts?.timeoutMs??8000;
    const stillNeeded=opts?.stillNeeded??(()=>true);
    const now=performance.now()/1000;
    activeTier=budget.tier;
    architecture.update(eye.x,eye.z,now);
    plan(x,z,dirX,dirZ,eye,budget);
    const insideKyoto=insideLegacyUnion(x,z,Math.min(Math.max(1400,budget.detailRadius*540),1800));

    const nearTargets:[string,Layer][]=[];
    const skyTargets:[string,Layer][]=[];
    for(const [id,t] of wanted){
      if(t.zoom===16 && nearTargets.length<maxNear)nearTargets.push([id,t]);
      else if(t.zoom===12 && skyTargets.length<maxSkyline)skyTargets.push([id,t]);
    }
    const queueList=[...skyTargets,...nearTargets];
    const concurrency=Math.max(3,budget.buildingConcurrency);
    let cursor=0;
    const worker=async()=>{
      while(cursor<queueList.length && stillNeeded()){
        const [id,t]=queueList[cursor++];
        if(!wanted.has(id))continue;
        await startTile(id,t);
      }
    };
    const tileWork=Promise.all(Array.from({length:Math.min(concurrency,queueList.length)},()=>worker()));
    const hoodWork=insideKyoto?Promise.resolve():neighborhoods.preload(x,z,dirX,dirZ,detail,eye,budget,maxNeighborhoods);

    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await Promise.race([
        Promise.allSettled([tileWork,hoodWork]),
        new Promise<void>(resolve=>{timer=setTimeout(resolve,timeoutMs);}),
      ]);
    }finally{
      if(timer!==undefined)clearTimeout(timer);
    }
    if(shadowDirty){invalidateShadow();shadowDirty=false;}
  }
  const setAerialPhoto=(primary:{photo:THREE.Texture;box:Box}|null,broad:{photo:THREE.Texture;box:Box}|null)=>{
    updateBuildingAerialUniforms(aerialUniforms,primary,broad);
  };
  return {update,preloadArea,setAerialPhoto,excludesTree:architecture.excludesTree,clearingBoxes:architecture.excludesTree.boxes};
}
