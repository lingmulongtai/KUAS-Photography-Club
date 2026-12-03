// node tools/scenery-shader-fixture.cjs; open the URL in a WebGL2 browser.
// Real production forest, snow, beam and railway shaders, including their instance layouts.
const {build}=require('esbuild');
const http=require('node:http');
const {readFileSync}=require('node:fs');
const {gunzipSync}=require('node:zlib');
(async()=>{
  const rails=JSON.parse(gunzipSync(readFileSync('public/kyoto/railways.json.gz')));
  const result=await build({stdin:{resolveDir:process.cwd(),contents:`
import * as THREE from 'three';
import {CLOUD_SHADOW_GLSL,ENV_GLSL,createEnv} from './src/scripts/hero/env.ts';
import {createForest} from './src/scripts/hero/trees.ts';
import {buildSnow} from './src/scripts/hero/season-effects.ts';
import {buildKiyomizuBeam} from './src/scripts/hero/kiyomizu-beam.ts';
import {buildRailways} from './src/scripts/hero/railways.ts';
import {buildAircraft} from './src/scripts/hero/aircraft.ts';
import {buildSouthOverview} from './src/scripts/hero/south-overview.ts';
import {buildClouds} from './src/scripts/hero/clouds.ts';
import {createCloudBlur} from './src/scripts/hero/cloud-blur.ts';
import {createSunRays} from './src/scripts/hero/sun-rays.ts';
import {buildTerrain} from './src/scripts/hero/terrain.ts';
const renderer=new THREE.WebGLRenderer({antialias:false});renderer.setSize(320,240);document.body.append(renderer.domElement);
renderer.debug.onShaderError=(gl,program,vs,fs)=>{throw Error(gl.getProgramInfoLog(program)+' '+gl.getShaderInfoLog(vs)+' '+gl.getShaderInfoLog(fs));};
const env=createEnv();env.uSnow.value=1;env.uSpring.value=1;env.uAutumn.value=1;env.uSunDir.value.set(.3,.8,.3).normalize();env.uSunLight.value.setRGB(1,1,1);env.uShadowOn.value=1;env.uCloudShadowOn.value=1;env.uCloudShadowSun.value.copy(env.uSunDir.value);env.uSunbreak.value=.75;
const depth=new THREE.DepthTexture(1,1,THREE.UnsignedIntType);depth.compareFunction=THREE.LessEqualCompare;depth.needsUpdate=true;env.uShadowMap.value=depth;
const built=new THREE.DataTexture(new Uint8Array([0,0,0,0]),1,1);built.needsUpdate=true;env.uBuilt.value=built;
const image=document.createElement('canvas');image.width=image.height=32;const ctx=image.getContext('2d');ctx.fillStyle='#22551e';ctx.fillRect(0,0,32,32);
const box=[-11000,-11000,11000,11000];
const hf={bounds:box,height:()=>0,normal:(_x,_z,_step,out)=>Object.assign(out,{x:0,y:1,z:0})};
const photo=new THREE.CanvasTexture(image);
const normal=new THREE.DataTexture(new Uint8Array([128,255,128,255]),1,1);normal.needsUpdate=true;
const terrain=buildTerrain(env,{...hf,bounds:box},{x:0,z:0},{aerialWide:photo,aerialWideBox:box,aerialCity:photo,aerialCityBox:box,normalFar:normal,normalFarBox:box,normalNear:normal,normalNearBox:box,photos:[box]},16);terrain.setPhoto(0,photo);
const makeForest=(quality,extra=[])=>createForest(env,hf,quality,[{photo:image,box}],()=>1,()=>false,extra);
const forest=makeForest(.55,[{x:0,y:0,z:0,cherry:true}]);forest.plant({x:0,z:0},0);
const snow=buildSnow(env,.55),rail=buildRailways(env,()=>0,${JSON.stringify(rails.routes)}),beam=buildKiyomizuBeam(env,()=>0);
const aircraft=buildAircraft(env);
const camera=new THREE.PerspectiveCamera(60,4/3,1,60000);camera.position.set(0,80,130);camera.lookAt(0,0,0);
window.runSceneryChecks=async()=>{
 const stats=[];
 const south=await buildSouthOverview(env,[[0,0,20,15,14,.3,0]],()=>0);
 for(const quality of [.55,1]){
  const canopy=makeForest(quality);canopy.plant({x:0,z:0},0);
  let farInstances=0,triangles=0;
  for(const mesh of canopy.group.children){
   const geo=mesh.geometry,pos=geo.getAttribute('iPos'),vox=geo.getAttribute('aVox'),faces=geo.index.count/3;
   if(!Array.from(vox.array).every(v=>v>0))throw Error('Round canopy returned in a forest LOD');
   triangles+=faces*geo.instanceCount;
   for(let i=0;i<pos.count;i++){
     const distance=Math.hypot(pos.getX(i),pos.getZ(i));
     if(distance>=240 && faces>24)throw Error('Canopy exceeded its two-block budget beyond individual crowns');
     // The 6.2 km stand boundary is staggered by up to ten percent.
     if(distance>=6820){if(faces>12)throw Error('Far canopy exceeded its box budget');farInstances++;}
   }
   geo.dispose();
  }
  if(farInstances<100)throw Error('Distant forest was not covered');
  stats.push({name:'block-forest-budget',quality,instances:canopy.count,farInstances,triangles});
 }
 const probeClouds=buildClouds(env,7919,1,'spring');probeClouds.prepareField(renderer,camera.position);
 for(const [name,object] of [['terrain',terrain.mesh],['south-overview',south.mesh],['forest',forest.group],['snow',snow.points],['railways',rail.group],['aircraft',aircraft.mesh],['beam',beam]]){
  const scene=new THREE.Scene();scene.add(object);renderer.info.reset();renderer.render(scene,camera);
  const error=renderer.getContext().getError();if(error)throw Error(name+' GPU error '+error);
  const info={name,calls:renderer.info.render.calls,triangles:renderer.info.render.triangles,points:renderer.info.render.points};
  if(info.calls<1)throw Error(name+' was not drawn');stats.push(info);scene.remove(object);
 }
 {
  const probeMat=new THREE.ShaderMaterial({uniforms:env,vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
   fragmentShader:ENV_GLSL+CLOUD_SHADOW_GLSL+'void main(){vec3 pos=vec3((gl_FragCoord.x/64.-.5)*24000.,40.,(gl_FragCoord.y/64.-.5)*24000.);gl_FragColor=vec4(cloudShadow(pos),0.,0.,1.);}'});
  const geo=new THREE.PlaneGeometry(2,2),quad=new THREE.Mesh(geo,probeMat),probeScene=new THREE.Scene();quad.frustumCulled=false;probeScene.add(quad);
  const target=new THREE.WebGLRenderTarget(64,64,{type:THREE.FloatType,depthBuffer:false});
  const s0=new Float32Array(64*64*4),s1=new Float32Array(s0.length),s2=new Float32Array(s0.length);
  renderer.setRenderTarget(target);
  env.uCloudShadowWind.value.set(0,0);env.uCloudShadowBlur.value.set(0,0);probeClouds.prepareField(renderer,camera.position);renderer.render(probeScene,camera);renderer.readRenderTargetPixels(target,0,0,64,64,s0);
  env.uCloudShadowWind.value.set(.04,.01);env.uCloudShadowBlur.value.set(0,0);probeClouds.prepareField(renderer,camera.position);renderer.render(probeScene,camera);renderer.readRenderTargetPixels(target,0,0,64,64,s1);
  env.uCloudShadowWind.value.set(0,0);env.uCloudShadowBlur.value.set(.14,.03);probeClouds.prepareField(renderer,camera.position);renderer.render(probeScene,camera);renderer.readRenderTargetPixels(target,0,0,64,64,s2);
  renderer.setRenderTarget(null);target.dispose();geo.dispose();probeMat.dispose();
  let minS=Infinity,maxS=-Infinity,blurMinS=Infinity,shifted=0,sum0=0,sum0Sq=0,sum2=0,sum2Sq=0;
  const n=s0.length/4;
  for(let i=0;i<s0.length;i+=4){
   const a=s0[i],b=s1[i],c=s2[i];
   if(!Number.isFinite(a)||a<.339||a>1.001||!Number.isFinite(b)||b<.339||b>1.001||!Number.isFinite(c)||c<.339||c>1.001)throw Error('Invalid cloudShadow probe value: '+a+' / '+b+' / '+c);
   if(a<minS)minS=a;if(a>maxS)maxS=a;if(c<blurMinS)blurMinS=c;
   if(Math.abs(a-b)>.015)shifted++;
   sum0+=a;sum0Sq+=a*a;sum2+=c;sum2Sq+=c*c;
  }
  const var0=sum0Sq/n-(sum0/n)**2,var2=sum2Sq/n-(sum2/n)**2;
  const gpuError=renderer.getContext().getError();
  if(gpuError||maxS<=.95||minS>=.80||shifted<20||var2>=var0)throw Error('Cloud shadow probe failed: '+JSON.stringify({gpuError,minS,blurMinS,maxS,shifted,var0,var2}));
  stats.push({name:'cloud-shadow-ground-probe',minS,blurMinS,maxS,shifted,var0,var2});
  env.uCloudShadowWind.value.set(0,0);env.uCloudShadowBlur.value.set(0,0);
 }
 {
  const rayCam=new THREE.PerspectiveCamera(45,4/3,20,100000);
  rayCam.position.set(0,260,0);rayCam.lookAt(-4000,320,-6000);rayCam.updateMatrixWorld();
  probeClouds.prepareField(renderer,rayCam.position);
  const savedSun=env.uSunDir.value.clone(),savedShadowSun=env.uCloudShadowSun.value.clone();
  const savedSunLight=env.uSunLight.value.clone(),savedCloudLight=env.uCloudLight.value.clone(),savedOn=env.uCloudShadowOn.value;
  env.uSunDir.value.set(-.55,.38,-.74).normalize();env.uCloudShadowSun.value.copy(env.uSunDir.value);
  env.uSunLight.value.setRGB(2.6,2.3,1.9);env.uCloudLight.value.setRGB(1.1,1.1,1.1);env.uCloudShadowOn.value=1;
  const depthTarget=new THREE.WebGLRenderTarget(128,96,{depthBuffer:true,depthTexture:new THREE.DepthTexture(128,96)});
  const hdrTarget=new THREE.WebGLRenderTarget(128,96,{type:THREE.FloatType,depthBuffer:false});
  const zeroTarget=new THREE.WebGLRenderTarget(128,96,{type:THREE.FloatType,depthBuffer:false});
  const writeDummy=new THREE.WebGLRenderTarget(128,96,{type:THREE.FloatType,depthBuffer:false});
  const oldTarget=renderer.getRenderTarget(),oldColor=renderer.getClearColor(new THREE.Color()).clone(),oldAlpha=renderer.getClearAlpha();
  const sunRays=createSunRays(env,rayCam,1);
  sunRays.pass.setSize(128,96);sunRays.setDepthTexture(depthTarget.depthTexture);
  const depthScene=new THREE.Scene();
  const ground=new THREE.Mesh(new THREE.PlaneGeometry(32000,32000),new THREE.MeshBasicMaterial());
  ground.rotation.x=-Math.PI/2;depthScene.add(ground);
  renderer.setRenderTarget(depthTarget);renderer.setClearColor(0,1);renderer.clear(true,true,false);renderer.render(depthScene,rayCam);
  renderer.setRenderTarget(hdrTarget);renderer.setClearColor(0,0);renderer.clear(true,false,false);
  sunRays.pass.render(renderer,writeDummy,hdrTarget);
  const litPixels=new Float32Array(128*96*4);renderer.readRenderTargetPixels(hdrTarget,0,0,128,96,litPixels);
  env.uCloudShadowOn.value=0;
  renderer.setRenderTarget(zeroTarget);renderer.setClearColor(0,0);renderer.clear(true,false,false);
  sunRays.pass.render(renderer,writeDummy,zeroTarget);
  const nightPixels=new Float32Array(litPixels.length);renderer.readRenderTargetPixels(zeroTarget,0,0,128,96,nightPixels);
  renderer.setRenderTarget(oldTarget);renderer.setClearColor(oldColor,oldAlpha);
  let maxRay=0,minRay=Infinity,maxNight=0;
  for(let i=0;i<litPixels.length;i+=4){
   const lum=.2126*litPixels[i]+.7152*litPixels[i+1]+.0722*litPixels[i+2];
   const nlum=Math.abs(nightPixels[i])+Math.abs(nightPixels[i+1])+Math.abs(nightPixels[i+2]);
   if(!Number.isFinite(lum)||lum<0||!Number.isFinite(nlum))throw Error('Non-finite sun ray pixel');
   if(lum>maxRay)maxRay=lum;if(lum<minRay)minRay=lum;if(nlum>maxNight)maxNight=nlum;
  }
  const gpuError=renderer.getContext().getError();
  sunRays.dispose();depthTarget.dispose();hdrTarget.dispose();zeroTarget.dispose();writeDummy.dispose();
  ground.geometry.dispose();ground.material.dispose();
  env.uSunDir.value.copy(savedSun);env.uCloudShadowSun.value.copy(savedShadowSun);
  env.uSunLight.value.copy(savedSunLight);env.uCloudLight.value.copy(savedCloudLight);env.uCloudShadowOn.value=savedOn;
  if(gpuError||maxRay<=.008||maxRay<=minRay*1.4||maxNight>1e-5)throw Error('Sun ray probe failed: '+JSON.stringify({gpuError,minRay,maxRay,maxNight}));
  stats.push({name:'volumetric-sun-rays',minRay,maxRay,maxNight});
 }
 probeClouds.mesh.geometry.dispose();probeClouds.mesh.material.dispose();
 for(const quality of [.55,1]) for(const [climate,seed] of [['winter',7919],['winter',31676],['winter',39595],['summer',7919],['summer',31676],['summer',79190]]){
  const clouds=buildClouds(env,seed,quality,climate),scene=new THREE.Scene();scene.add(clouds.mesh);
  camera.lookAt(0,1800,0);clouds.prepareField(renderer,camera.position);renderer.info.reset();renderer.render(scene,camera);
  const error=renderer.getContext().getError();if(error)throw Error('Cloud GPU error '+error);
  if(renderer.info.render.calls<1)throw Error('Cloud layer was not drawn');
  stats.push({name:'cloud-'+climate+'-'+clouds.weather.style,quality,calls:renderer.info.render.calls});
  if(climate==='winter'&&seed===7919){
   // Run the shipped density function on fixed world positions, varying only its LOD distance.
   // The old 6/14 km cut-offs produced large density jumps even for an infinitesimal move.
   const fragment=clouds.mesh.material.fragmentShader.split('      void main(){')[0];
   const probe=new THREE.ShaderMaterial({defines:clouds.mesh.material.defines,uniforms:{...clouds.mesh.material.uniforms,uProbeDistance:{value:0}},
    vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:fragment+'uniform float uProbeDistance; void main(){vec3 pos=vec3((gl_FragCoord.x/64.-.5)*32000.,uBase+(uTop-uBase)*.35,(gl_FragCoord.y/32.-.5)*32000.);gl_FragColor=vec4(density(pos,uProbeDistance,coarse(pos)),0.,0.,1.);}'});
   const geo=new THREE.PlaneGeometry(2,2),quad=new THREE.Mesh(geo,probe),probes=new THREE.Scene();quad.frustumCulled=false;probes.add(quad);
   const target=new THREE.WebGLRenderTarget(64,32,{type:THREE.FloatType,depthBuffer:false});
   const a=new Float32Array(64*32*4),b=new Float32Array(a.length);let maxJump=0,maxDensity=0;
   renderer.setRenderTarget(target);
   for(const boundary of [4000,6000,8000,10000,14000,16000]){
    for(const [offset,pixels] of [[-.1,a],[.1,b]]){
     probe.uniforms.uProbeDistance.value=boundary+offset;renderer.render(probes,camera);renderer.readRenderTargetPixels(target,0,0,64,32,pixels);
    }
    for(let i=0;i<a.length;i+=4){if(!Number.isFinite(a[i])||!Number.isFinite(b[i]))throw Error('Non-finite cloud density');maxJump=Math.max(maxJump,Math.abs(a[i]-b[i]));maxDensity=Math.max(maxDensity,a[i],b[i]);}
   }
   renderer.setRenderTarget(null);target.dispose();geo.dispose();probe.dispose();
   if(maxDensity<.1)throw Error('Cloud continuity probe did not sample a cloud');
   if(maxJump>.002)throw Error('Cloud detail distance discontinuity: '+maxJump);
   stats.push({name:'winter-cloud-continuity',quality,maxJump,maxDensity});
  }
  if(climate==='summer'&&seed===79190){
   const blur=createCloudBlur(renderer,camera,clouds.mesh),out=new THREE.WebGLRenderTarget(128,96,{depthBuffer:true});
   const sharp=new Uint8Array(128*96*4),moving=new Uint8Array(sharp.length);
   const oldColor=renderer.getClearColor(new THREE.Color()).clone(),oldAlpha=renderer.getClearAlpha(),oldReset=renderer.info.autoReset;
   renderer.setRenderTarget(out);renderer.setClearColor(0,0);renderer.info.autoReset=false;
   renderer.info.reset();blur.render([0,0],128,96,1,()=>renderer.render(scene,camera));
   const stillCalls=renderer.info.render.calls;renderer.readRenderTargetPixels(out,0,0,128,96,sharp);
   renderer.info.reset();blur.render([.03,.01],128,96,1,()=>renderer.render(scene,camera));
   const movingCalls=renderer.info.render.calls;renderer.readRenderTargetPixels(out,0,0,128,96,moving);
   let changed=0;for(let i=0;i<sharp.length;i++)if(Math.abs(sharp[i]-moving[i])>2)changed++;
   const gpuError=renderer.getContext().getError();
   renderer.setRenderTarget(null);renderer.setClearColor(oldColor,oldAlpha);renderer.info.autoReset=oldReset;out.dispose();blur.dispose();
   // Both paths integrate the volume and then composite it at display resolution.
   if(gpuError||stillCalls!==2||movingCalls!==2||changed<20)throw Error('Cloud blur failed: '+JSON.stringify({gpuError,stillCalls,movingCalls,changed}));
   stats.push({name:'cloud-motion-blur',quality,stillCalls,movingCalls,changed});
  }
  clouds.mesh.geometry.dispose();clouds.mesh.material.dispose();
 }
 const result={passed:true,stats};document.querySelector('pre').textContent=JSON.stringify(result,null,2);return result;
};
`},bundle:true,format:'iife',write:false});
  http.createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bundle.js'?'application/javascript':'text/html');
    res.end(req.url==='/bundle.js'?result.outputFiles[0].text:'<!doctype html><title>Scenery shader verification</title><button onclick="runSceneryChecks()">Run scenery checks</button><pre>Ready</pre><script src="/bundle.js"></script>');
  }).listen(Number(process.env.SCENERY_PORT)||4331,'127.0.0.1',()=>console.log(`http://127.0.0.1:${Number(process.env.SCENERY_PORT)||4331}`));
})().catch(error=>{console.error(error);process.exitCode=1;});
