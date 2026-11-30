/** Export the same architectural models used by the Kyoto panorama in georeferenced glTF. */
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {packLandmark} from './landmark-glb.mjs';
import {roofNormalUri,tileCoordinates} from './roof-tile-material.mjs';
import {maritimeMuseum,museumParts} from './maritime-museum.mjs';
import {cityMuseum,cityMuseumParts,cityMuseumRing} from './kobe-city-museum.mjs';
import {portTower} from './port-tower.mjs';
import {mayaStations} from './maya-stations.mjs';
import {districtModel} from './nankinmachi.mjs';
import {kasugaBuildings} from './kasuga.mjs';
import {flightAviary} from './aviary.mjs';
import {greatBuddhaHall,nandaimon} from './todaiji.mjs';
import {hikoneKeep,harborHotel,roseGarden} from './outing-landmarks.mjs';

const project=fileURLToPath(new URL('../../',import.meta.url));
const output=new URL('../../public/kansai/landmarks/',import.meta.url);
const kyoto=new URL('../../public/kyoto/',import.meta.url);
const vite=await createServer({root:project,configFile:false,server:{middlewareMode:true,hmr:false,watch:null},logLevel:'error'});
const load=file=>vite.ssrLoadModule('/src/scripts/hero/'+file+'.ts');
const manifest=[];
const oldFetch=globalThis.fetch;
globalThis.fetch=async url=>typeof url==='string'&&url.startsWith('/kyoto/')?
  new Response(await fs.readFile(new URL(url.slice(7),kyoto))):oldFetch(url);
function glb(parts, selectedAttributes){
  const p=[],normal=[],color=[],indices=[],min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  const tiled=parts.some(part=>part.tiles),uv=[],roofIndices=[];
  for(const {geo,color:rgb,tiles} of parts){
    const faces=tiles?roofIndices:indices;
    const pos=geo.getAttribute('position'),norm=geo.getAttribute('normal'),start=p.length/3;
    for(let i=0;i<pos.count;i++){
      const v=[pos.getX(i),pos.getY(i),pos.getZ(i)];p.push(...v);
      for(let j=0;j<3;j++){min[j]=Math.min(min[j],v[j]);max[j]=Math.max(max[j],v[j]);}
      if(tiled)uv.push(...(tiles?tileCoordinates(v,[norm.getX(i),norm.getY(i),norm.getZ(i)]):[0,0]));
      normal.push(norm.getX(i),norm.getY(i),norm.getZ(i));color.push(...rgb.map(c=>Math.round(Math.min(1,c)*255)),255);
    }
    if(geo.index)for(const i of geo.index.array)faces.push(start+i);
    else for(let i=0;i<pos.count;i++)faces.push(start+i);
  }
  const views=[], accessors=[], chunks=[];
  let offset=0;
  function accessor(array, componentType, type, components, extra={}) {
    const bufferView=views.length;
    views.push({buffer:0,byteOffset:offset,byteLength:array.byteLength});
    const padding=(4-array.byteLength%4)%4;
    chunks.push(Buffer.from(array.buffer),Buffer.alloc(padding));
    offset+=array.byteLength+padding;
    return accessors.push({bufferView,componentType,count:array.length/components,type,...extra})-1;
  }
  const attributes={
    POSITION:accessor(new Float32Array(p),5126,'VEC3',3,{min,max}),
    NORMAL:accessor(new Float32Array(normal),5126,'VEC3',3),
    COLOR_0:accessor(new Uint8Array(color),5121,'VEC4',4,{normalized:true}),
  };
  function primitive(attributes, faces, material) {
    if(faces.length===p.length/3 && faces.every((index,i)=>index===i))return {attributes,material};
    // glTF reserves the largest value of each index type for primitive restart.
    const short=faces.every(index=>index<65535);
    const indices=accessor(short?new Uint16Array(faces):new Uint32Array(faces),short?5123:5125,'SCALAR',1);
    return {attributes,material,indices};
  }
  const primitives=[primitive(attributes,indices,0)];
  const doc={asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0}],meshes:[{primitives}],
    materials:[{doubleSided:true,pbrMetallicRoughness:{metallicFactor:0,roughnessFactor:.88}}],
    bufferViews:views,accessors};
  if(tiled){
    const texcoord=accessor(new Float32Array(uv),5126,'VEC2',2);
    primitives.push(primitive({...attributes,TEXCOORD_0:texcoord},roofIndices,1));
    doc.images=[{uri:roofNormalUri}];
    doc.samplers=[{magFilter:9729,minFilter:9987,wrapS:10497,wrapT:10497}];
    doc.textures=[{source:0,sampler:0}];
    doc.materials.push({...doc.materials[0],name:'Fired tile courses',normalTexture:{index:0}});
  }
  doc.buffers=[{byteLength:offset}];
  return {data: packLandmark(doc, Buffer.concat(chunks), selectedAttributes), min, max};
}
try{
  const {LANDMARKS}=await load('landmarks'),{imperialPalace}=await load('imperial-palace'),{nijoCastle}=await load('nijo-castle');
  const {BYODOIN_CENTER,byodoinParts}=await load('byodoin'),{fushimiInari,INARI_BUILDINGS}=await load('fushimi-inari');
  const {ORIGIN,M_PER_DEG_LON,M_PER_DEG_LAT}=await load('geo');
  const geo=(x,z)=>[ORIGIN.lon+x/M_PER_DEG_LON,ORIGIN.lat-z/M_PER_DEG_LAT];
  const rect=(w,s,e,n)=>[[w,s],[e,s],[e,n],[w,n]];
  const {loadHeightfield}=await load('heightfield'),{loadBuildings}=await load('buildings-data');
  const meta=JSON.parse(await fs.readFile(new URL('terrain.json',kyoto)));
  const hf=await loadHeightfield(meta),ground=(x,z)=>hf.height(x,z);
  await fs.mkdir(output,{recursive:true});
  async function save(id,parts,lon,lat,masks,pref='26',{approaches,selectedAttributes}={}){
    const {data,min,max}=glb(parts,selectedAttributes),dx=M_PER_DEG_LON,dy=M_PER_DEG_LAT;
    await fs.writeFile(new URL(id+'.glb',output),data);
    const rings=masks??[rect(lon+min[0]/dx,lat-max[2]/dy,lon+max[0]/dx,lat-min[2]/dy)];
    manifest.push({id,pref,lon,lat,file:'/kansai/landmarks/'+id+'.glb',rings,approaches});
  }
  for(const [name,l] of Object.entries(LANDMARKS)){
    const [lon,lat]=l.lat===undefined?geo(l.x,l.z):[l.lon,l.lat];
    await save(name,l.parts,lon,lat);
  }
  for(const [name,sites] of [['imperial-palace',imperialPalace()],['nijo-castle',nijoCastle()]]){
    const items=Object.values(sites),origin=items[0],parts=[],masks=[];
    for(const l of items){
      let x0=Infinity,x1=-Infinity,z0=Infinity,z1=-Infinity;
      for(const part of l.parts){
        const g=part.geo;g.rotateY(l.rotY??0);g.computeBoundingBox();
        x0=Math.min(x0,g.boundingBox.min.x);x1=Math.max(x1,g.boundingBox.max.x);
        z0=Math.min(z0,g.boundingBox.min.z);z1=Math.max(z1,g.boundingBox.max.z);
        g.translate(l.x-origin.x,ground(l.x,l.z)-ground(origin.x,origin.z),l.z-origin.z);parts.push(part);
      }
      masks.push(rect(l.x+x0,l.z+z0,l.x+x1,l.z+z1).map(([x,z])=>geo(x,z)));
    }
    await save(name,parts,...geo(origin.x,origin.z),masks);
  }
  const byodoin=byodoinParts(()=>0);
  for(const {geo:g} of byodoin)g.translate(-BYODOIN_CENTER.x,0,-BYODOIN_CENTER.z);
  await save('byodoin',byodoin,...geo(BYODOIN_CENTER.x,BYODOIN_CENTER.z));
  const anchor=INARI_BUILDINGS[0],inari=fushimiInari(ground);
  for(const {geo:g} of inari)g.translate(-anchor.x,-ground(anchor.x,anchor.z),-anchor.z);
  const inariMasks=INARI_BUILDINGS.map(b=>rect(-b.w/2,-b.d/2,b.w/2,b.d/2).map(([x,z])=>{
    const a=b.angle*Math.PI/180;return geo(b.x+x*Math.cos(a)-z*Math.sin(a),b.z+x*Math.sin(a)+z*Math.cos(a));
  }));
  await save('inari',inari,...geo(anchor.x,anchor.z),inariMasks);
  const indicesOnly = new Set();
  for(const station of mayaStations()){
    await save(station.id,station.parts,station.lon,station.lat,[station.ring],'28',{approaches:station.approaches,selectedAttributes:indicesOnly});
  }
  await save('kobe-port-tower',portTower(),135.1867241,34.6826279,undefined,'28');
  const hotel=JSON.parse(await fs.readFile(new URL('harbor-hotel.json',import.meta.url)));
  const hotelMask=hotel.floorOutlines[0].map(([x,z])=>[hotel.lon+x/91644,hotel.lat-z/110940]);
  await save('kobe-harbor-hotel',harborHotel(hotel),hotel.lon,hotel.lat,[hotelMask],'28');
  await save('kobe-city-museum',cityMuseumParts(),cityMuseum.lon,cityMuseum.lat,[cityMuseumRing()],'28');
  const museumRing=maritimeMuseum.outline.map(([x,z])=>[maritimeMuseum.lon+x/91644,maritimeMuseum.lat-z/110940]);
  await save('kobe-maritime-museum',museumParts(),maritimeMuseum.lon,maritimeMuseum.lat,[museumRing],'28');
  const {block}=await load('compound-models'),{roof}=await load('temple-models');
  // The gates retain smaller Brotli transfers when their positions and normals stay uncompressed.
  const districtAttributes = new Set(['COLOR_0']);
  for(const site of JSON.parse(await fs.readFile(new URL('nankinmachi.json',output)))){
    const {id,parts}=districtModel(site,block);
    await save(id,parts,...site.center,[site.ring],'28',{selectedAttributes:districtAttributes});
  }
  await save('todaiji',greatBuddhaHall(block,roof),135.83987322,34.68899310,undefined,'29');
  const gateOutline=[[135.84009871,34.68590614],[135.84010139,34.68569441],[135.83965212,34.68569110],[135.83964944,34.68590173]];
  await save('todaiji-nandaimon',nandaimon(block,roof),135.83987561,34.68579835,[gateOutline],'29');
  const kasuga=JSON.parse(await fs.readFile(new URL('kasuga-footprints.geojson',output)));
  for(const {id,parts,lon,lat,ring} of kasugaBuildings(kasuga.features,block)){
    await save(id,parts,lon,lat,[ring],'29',{selectedAttributes:indicesOnly});
  }
  await save('hikone-keep',hikoneKeep(block,roof),136.25184170,35.27645385,undefined,'25',{selectedAttributes:indicesOnly});
  // build_osaka_keep.py retains the source ellipsoid height of the surveyed keep.
  manifest.push({id:'osaka-keep',pref:'27',lon:135.525856,lat:34.687373,ellipsoidHeight:68.477,
    file:'/kansai/landmarks/osaka-keep.glb',rings:[rect(135.525608,34.687154,135.526093,34.687592)]});
  const biwa=JSON.parse(await fs.readFile(new URL('biwa-museum.geojson',output)));
  manifest.push({id:'biwa-museum',pref:'25',lon:135.9351978,lat:35.074304,file:'/kansai/landmarks/biwa-museum.glb',
    rings:biwa.features.map(feature=>feature.geometry.coordinates[0])});
  const botanical=JSON.parse(await fs.readFile(new URL('kitayama-conservatory.geojson',output)));
  manifest.push({id:'kitayama-conservatory',pref:'26',lon:135.7609759,lat:35.0482789,file:'/kansai/landmarks/kitayama-conservatory.glb',
    rings:botanical.features.map(feature=>feature.geometry.coordinates[0])});
  const lotus=JSON.parse(await fs.readFile(new URL('lotus-pavilion.geojson',output)));
  manifest.push({id:'lotus-pavilion',pref:'25',lon:135.9404719,lat:35.0736969,file:'/kansai/landmarks/lotus-pavilion.glb',
    rings:lotus.features.map(feature=>feature.geometry.coordinates[0])});
  const aviary=flightAviary(),outline=JSON.parse(await fs.readFile(new URL('tennoji-aviary.geojson',output)));
  await save('tennoji-aviary',aviary.parts,aviary.lon,aviary.lat,outline.geometry.coordinates,'27');
  const garden=JSON.parse(await fs.readFile(new URL('nakanoshima-beds.json',output)));
  const roseLon=135.50788,roseLat=34.69240;
  await save('nakanoshima-roses',roseGarden(garden.beds,roseLon,roseLat),roseLon,roseLat,[],'27');
  const {STATION_CENTER:station}=await load('kyoto-station');
  const matches=JSON.parse(await fs.readFile(new URL('../../src/data/kyoto-station-replacements.json',import.meta.url)));
  const buildings=await loadBuildings(),rings=[rect(-335.2,1911.35,142.74,2004.04).map(([x,z])=>geo(x,z))];
  for(const [i] of matches.boxes){
    const b=buildings.boxes[i],c=Math.cos(b.angle),s=Math.sin(b.angle);
    rings.push(rect(-b.w/2,-b.d/2,b.w/2,b.d/2).map(([x,z])=>geo(b.x+c*x-s*z,b.z+s*x+c*z)));
  }
  for(const [i] of matches.polys){
    const r=buildings.polys[i].ring,poly=[];
    for(let j=0;j<r.length;j+=2)poly.push(geo(r[j],r[j+1]));
    rings.push(poly);
  }
  const [lon,lat]=geo(station.x,station.z);
  manifest.push({id:'station-district',pref:'26',lon,lat,file:'/kyoto/kyoto-station-district.glb',rings});
  for(const catalogue of ['surveyed-sites.json','temple-roofs.json','osaka-surveys.json']){
    manifest.push(...JSON.parse(await fs.readFile(new URL(catalogue,output))));
  }
  await fs.writeFile(new URL('index.json',output),JSON.stringify(manifest)+'\n');
  console.log(manifest.length+' georeferenced architectural models');
}finally{globalThis.fetch=oldFetch;await vite.close();}
