import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {build}=require('esbuild'),Module=require('node:module');

test('regional water follows the Yamashina canal bends without a camera-dependent floating bank',async(t)=>{
  const result=await build({stdin:{resolveDir:process.cwd(),contents:`
    export {biwaSurface,osakaWaterSurface,waterMaterial,waterProfile,buildWater,buildWaterAsync} from './src/scripts/hero/water.ts';
    export {applyYogoLakebed,inYogoLake,YOGO_WATER_LEVEL} from './src/scripts/hero/yogo-shoreline.ts';
    export {loadLines} from './src/scripts/hero/lines-data.ts';
    export {loadHeightfield} from './src/scripts/hero/heightfield.ts';
    export {createEnv} from './src/scripts/hero/env.ts';
  `},bundle:true,platform:'node',format:'cjs',write:false,logLevel:'silent'});
  const mod=new Module(import.meta.url);mod.filename=import.meta.filename;mod.paths=modulePaths();mod._compile(result.outputFiles[0].text,import.meta.filename);
  const {biwaSurface,osakaWaterSurface,waterMaterial,waterProfile,buildWater,buildWaterAsync,applyYogoLakebed,inYogoLake,YOGO_WATER_LEVEL,loadLines,loadHeightfield,createEnv}=mod.exports;
  const original=globalThis.fetch;globalThis.fetch=async path=>new Response(await readFile(new URL('../public'+path,import.meta.url)));t.after(()=>{globalThis.fetch=original;});
  const meta=JSON.parse(await readFile(new URL('../public/kyoto/terrain.json',import.meta.url))),hf=await loadHeightfield(meta);
  const env=createEnv();
  const biwa=await biwaSurface(env,{}),[lake,river,yogo]=biwa.children;
  const {Raycaster,Vector3}=require('three');
  const rayAt=(lat,lon)=>new Raycaster(new Vector3((lon-135.7595)*91284.17129262601,1500,(35.0036-lat)*110940.6404266756),new Vector3(0,-1,0));
  for(const [lat,lon] of [[35.025,135.895],[35.027,135.898],[35.25,136.1]]){
    assert.ok(Math.abs(rayAt(lat,lon).intersectObject(lake)[0].point.y-85)<1e-6,'same surveyed lake on both sides of the old corner');
  }
  assert.ok(Math.abs(rayAt(35.52405,136.19357).intersectObject(yogo)[0].point.y-YOGO_WATER_LEVEL)<1e-4,'z15 Lake Yogo covers centre');
  assert.equal(inYogoLake(39620,-57800),true,'Lake Yogo centre is inside z15 mask');
  assert.ok(applyYogoLakebed(39620,-57800,145)<YOGO_WATER_LEVEL,'Lake Yogo bed is carved cleanly below water level');
  assert.equal(rayAt(35.208,136.063).intersectObject(lake).length,0,'Okishima remains land');
  assert.ok(Math.abs(rayAt(34.9731,135.9065).intersectObject(river)[0].point.y-85)<1e-6,'water beneath Karahashi');
  assert.ok(Math.abs(rayAt(34.8920,135.8065).intersectObject(river)[0].point.y-85)<1e-6,'continuous river channel reaches Uji Bridge past Amagase Dam');
  assert.equal(rayAt(34.8893,135.8077).intersectObject(river).length,0,'Byodo-in grounds stay dry beside Uji River');
  assert.equal(lake.material.uniforms.uWaterBias.value,.35,'near-shore lake bias stays tight');
  assert.equal(lake.material.polygonOffset,true,'distant Lake Biwa applies depth polygon offset');
  assert.ok(lake.material.polygonOffsetFactor<0&&lake.material.polygonOffsetUnits<0,'depth offset biases lake in front of coarse ground');
  assert.equal(river.material.polygonOffset,true,'Seta-Uji-Yodo river applies polygon offset matching osaka-rivers');
  assert.equal(river.material.polygonOffsetFactor,-2);
  assert.equal(river.material.polygonOffsetUnits,-5);
  assert.match(lake.material.vertexShader,/aWater\.x\s*>\s*1\.5/,'far-lake pull only activates on Lake Biwa');
  assert.match(river.material.vertexShader,/clamp\(dist\s*\*\s*\.0045,\s*\.85,\s*7\.5\)/,'Seta-Uji-Yodo camera pull ceiling raised to 7.5 m outside Karahashi');
  for(const mesh of [lake,river,yogo]){
    assert.equal(mesh.material.uniforms.uRoadCut.value,0,`${mesh.name} disables Kyoto road-mask discard`);
    assert.equal(mesh.material.uniforms.uHorizonFade.value,1,`${mesh.name} enables horizon fade`);
    assert.equal(mesh.material.uniforms.uGroundFar,env.uGroundFar,`${mesh.name} shares env.uGroundFar`);
  }

  // Per-fragment planar projection (no vertex-interpolated vReflClip) and shared horizon fade shader invariants
  assert.doesNotMatch(lake.material.vertexShader,/\bvReflClip\b/,'no vertex-interpolated vReflClip');
  assert.doesNotMatch(lake.material.fragmentShader,/\bvReflClip\b/,'no fragment varying vReflClip');
  assert.match(lake.material.fragmentShader,/uniform\s+mat4\s+uPlanarVP;/,'uPlanarVP declared in fragment shader');
  assert.match(lake.material.fragmentShader,/vec4\s+reflClip\s*=\s*uPlanarVP\s*\*\s*vec4\(vWorld\.x,\s*uPlanarPlaneY,\s*vWorld\.z,\s*1\.\);/,'reflClip computed per-fragment');
  assert.match(lake.material.fragmentShader,/vec3\s+fadeHorizon\s*\(/,'fadeHorizon helper present in water shader');
  assert.match(lake.material.fragmentShader,/uniform\s+float\s+uGroundFar;/,'uGroundFar uniform declared in water shader');
  assert.match(lake.material.fragmentShader,/if\s*\(uRoadCut\s*>\s*\.5\s*&&\s*road\.edge\s*<=\s*0\.\s*&&\s*vStable\s*<\s*\.001\)\s*discard;/,'road discard gated by uRoadCut');

  const defaultMat=waterMaterial(env,{},30,false);
  assert.equal(defaultMat.uniforms.uRoadCut.value,1,'default Kyoto city water keeps roadCut enabled');
  assert.equal(defaultMat.uniforms.uHorizonFade.value,0,'default city water keeps horizonFade off');
  defaultMat.dispose();

  // Osaka Bay & Rivers: retain municipal harbors (Kobe Port, Sakai, Izumiotsu, Kishiwada), keep KIX/UKB runways dry,
  // subdivide harbors & tidal transitions cleanly, and stay well within vertex budgets.
  const osakaSurf=await osakaWaterSurface(env,{});
  const bayMesh=osakaSurf.children.find(c=>c.name==='osaka-bay-harbors');
  const osakaRiverMesh=osakaSurf.children.find(c=>c.name==='osaka-rivers');
  assert.ok(bayMesh&&osakaRiverMesh,'osakaWaterSurface creates bay harbors and rivers meshes');
  const bayPos=bayMesh.geometry.getAttribute('position');
  const rivPos=osakaRiverMesh.geometry.getAttribute('position');
  const rivTidal=osakaRiverMesh.geometry.getAttribute('aTidal');
  assert.ok(bayPos.count>0&&bayPos.count<600000,`osaka-bay-harbors stays well under 600k verts: ${bayPos.count}`);
  assert.ok(rivPos.count>0&&rivPos.count<600000,`osaka-rivers stays well under 600k verts: ${rivPos.count}`);
  for(const mesh of [bayMesh,osakaRiverMesh]){
    assert.equal(mesh.material.uniforms.uRoadCut.value,0,`${mesh.name} disables road-mask discard`);
    assert.equal(mesh.material.uniforms.uHorizonFade.value,1,`${mesh.name} enables horizon fade`);
    assert.equal(mesh.material.uniforms.uGroundFar,env.uGroundFar,`${mesh.name} shares env.uGroundFar`);
  }

  // Verify municipal harbors previously culled by cz>55000 / (cx<-44500 && cz>37200) are preserved
  const countBayTrisNear=(lat,lon,radius)=>{
    const tx=(lon-135.7595)*91284.17129262601,tz=(35.0036-lat)*110940.6404266756;
    let hits=0;
    for(let i=0;i<bayPos.count;i+=3){
      const cx=(bayPos.getX(i)+bayPos.getX(i+1)+bayPos.getX(i+2))/3;
      const cz=(bayPos.getZ(i)+bayPos.getZ(i+1)+bayPos.getZ(i+2))/3;
      if(Math.hypot(cx-tx,cz-tz)<=radius)hits++;
    }
    return hits;
  };
  for(const [name,lat,lon] of [
    ['Kobe Port / Port Island channel',34.668,135.215],
    ['Sakai Old Port',34.581,135.462],
    ['Izumiotsu Harbor',34.502,135.396],
    ['Kishiwada Harbor',34.473,135.376],
  ]){
    assert.ok(countBayTrisNear(lat,lon,2000)>50,`${name} retains municipal harbor triangles`);
  }

  // Verify UKB, KIX1 and KIX2 runways stay dry (no harbor water hits along runway centerlines)
  for(const [name,x,z] of [
    ['Kobe Airport (UKB) runway',-48893,41148],
    ['KIX Island 1 runway',-47055,63937],
    ['KIX Island 2 runway',-48967,62538],
  ]){
    const ray=new Raycaster(new Vector3(x,1500,z),new Vector3(0,-1,0));
    assert.equal(ray.intersectObject(bayMesh).length,0,`${name} stays dry`);
  }

  // Verify tidal river triangles are smoothly subdivided (max - min <= 0.15 across all triangles)
  let maxTidalSpan=0;
  for(let i=0;i<rivTidal.count;i+=3){
    const a=rivTidal.getX(i),b=rivTidal.getX(i+1),c=rivTidal.getX(i+2);
    const span=Math.max(a,b,c)-Math.min(a,b,c);
    if(span>maxTidalSpan)maxTidalSpan=span;
  }
  assert.ok(maxTidalSpan<=0.15+1e-6,`osaka-rivers max per-triangle tidal span <= 0.15 (got ${maxTidalSpan})`);

  // Verify harbor refit lifts above coarse DEM bulges up to 8.0 m (no destructive 1.6 m cap outside airport OBBs)
  osakaSurf.refit(()=>4.2);
  let liftedAboveOldCap=0;
  for(let i=0;i<bayPos.count;i++){
    if(bayPos.getY(i)>4.5 && bayPos.getY(i)<=8.0)liftedAboveOldCap++;
  }
  assert.ok(liftedAboveOldCap>1000,'harbor water lifts cleanly above 200 m DEM slope beyond old 1.6 m cap');
  for(const c of osakaSurf.children){c.geometry.dispose();c.material.dispose();}
  for(const c of biwa.children){c.geometry.dispose();c.material.dispose();}

  assert.equal(waterProfile([{x:0,y:0},{x:100,y:0},{x:100,y:5},{x:0,y:5}],0)[0],1);
  assert.equal(waterProfile([{x:0,y:0},{x:60,y:0},{x:60,y:60},{x:0,y:60}],0)[0],0);
  const regions=JSON.parse(await readFile(new URL('../public/kyoto/regions.json',import.meta.url))).regions;
  for(const id of ['yamashina','uji','south','tennozan']){
    const region=regions.find(r=>r.id===id);assert.ok(region);
    const trimmed=await loadLines(`kansai/${id}-lake-remainder.json.gz`,region.lines.file,region.lines.box,region.lines.q);
    assert.ok(trimmed.length>0,`${id} lake remainder applies cleanly with matching checksum`);
  }
  for(const region of regions.filter(r=>r.id==='yamashina')){
    const lines=await loadLines(undefined,region.lines.file,region.lines.box,region.lines.q);
    const water=buildWater(createEnv(),hf,lines,{},24,undefined,true),p=water.geometry.getAttribute('position');
    assert.ok(p.count>0&&p.count<600000,`${region.id} stays within its one-area geometry budget: ${p.count}`);
    assert.equal(water.material.uniforms.uWaterBias.value,.35);
    let measured=0;for(let i=0;i<p.count;i+=3){
      const x=(p.getX(i)+p.getX(i+1)+p.getX(i+2))/3,z=(p.getZ(i)+p.getZ(i+1)+p.getZ(i+2))/3;
      if(x<5082||x>5218||z< -95.5||z>172)continue;
      const y=(p.getY(i)+p.getY(i+1)+p.getY(i+2))/3;assert.ok(y-hf.height(x,z)<1.6,'the documented canal no longer floats several metres above its bends');measured++;
    }
    assert.ok(measured>20,'the actual documented canal is sampled');water.geometry.dispose();water.material.dispose();
  }
  const confluence=regions.find(r=>r.id==='tennozan');assert.ok(confluence);
  const lines=await loadLines(undefined,confluence.lines.file,confluence.lines.box,confluence.lines.q);
  const water=buildWater(createEnv(),hf,lines,{},60,undefined,true);
  const p=water.geometry.getAttribute('position');
  assert.ok(p.count>0&&p.count<600000,`confluence water has bounded geometry: ${p.count}`);
  assert.equal(water.material.uniforms.uWaterBias.value,.35);
  const batched=await buildWaterAsync(createEnv(),hf,lines,{},60,undefined,true,()=>true);
  const bp=batched.geometry.getAttribute('position');assert.equal(bp.count,p.count);
  for(let i=0;i<p.count;i+=997)assert.equal(bp.getY(i),p.getY(i),'batched water matches the original');
  let current=true;setTimeout(()=>{current=false;},0);
  assert.equal(await buildWaterAsync(createEnv(),hf,lines,{},60,undefined,true,()=>current),null,'stale water preparation stops');
  batched.geometry.dispose();batched.material.dispose();
  water.geometry.dispose();water.material.dispose();
  const osaka=regions.find(r=>r.id==='osaka');assert.ok(osaka);
  const osakaLines=await loadLines(undefined,osaka.lines.file,osaka.lines.box,osaka.lines.q);
  const osakaWater=buildWater(createEnv(),hf,osakaLines,{},60,undefined,true);
  const op=osakaWater.geometry.getAttribute('position');
  assert.ok(op.count>0&&op.count<600000,`Osaka water has bounded geometry: ${op.count}`);
  assert.equal(osakaWater.material.uniforms.uWaterBias.value,.35);
  osakaWater.geometry.dispose();osakaWater.material.dispose();
});
function modulePaths(){return require.resolve.paths('three')??[];}
