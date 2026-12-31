import * as THREE from 'three';
import {decodeTreeCover} from './tree-cover';
import {decodedTexture,loadBinary,loadGrid, loadJSON, loadTexture, type GridMeta} from './data';
import {ENV_GLSL,SHADOW_GLSL,type Env} from './env';
import {SURFACE_WEATHER_GLSL,VALLEY_MIST_GLSL} from './valley-mist-glsl';
import {BAY_HANDOFF,toLocal,type Box} from './geo';
import {boundaryUniforms,HOME_BOUNDARY} from './regional-boundary';
import {STREET_LAMPS_GLSL} from './street-lamps-glsl.ts';
import {WATER_WAKE_GLSL} from './water-wake.ts';
import {computePhotoLayerTargets,regionalPhoto,type RegionalPhoto,type RegionalPhotoRadius} from './regional-photo';
import {Grid,type Heightfield} from './heightfield';
import {districtImagery,districtSampling,type District} from './regional-districts';
import {regionalBudgetForTier,type RegionalQualityBudget} from './adaptive-quality';
import {SHADOW_LAYER} from './shadow';
import {applyYogoLakebed,YOGO_REFINE_BOX} from './yogo-shoreline';
import {hasFrameBudget,yieldFrameWork} from './task-yield';
import {releaseGeometryOnUpload} from './geometry-memory.ts';
import {freezeStaticObject} from './static-scene';

interface Patch {box: Box; file: string}
interface GroundSurvey {grid: GridMeta; patches: Patch[]}
type Ground = (x:number,z:number)=>number;

export function boxDistance(x:number,z:number,b:Box) {
  return Math.hypot(Math.max(b[0]-x,0,x-b[2]),Math.max(b[1]-z,0,z-b[3]));
}

function patchAxis(lo:number,hi:number,edges:readonly number[],step:number,fine:readonly (readonly [number,number,number])[]) {
  const values = new Set([lo,hi]);
  for(let n=lo+step;n<hi;n+=step)values.add(n);
  for(const [start,end,fineStep] of fine){
    for(let n=Math.max(lo,start);n<Math.min(hi,end);n+=fineStep)values.add(n);
  }
  for(const edge of edges)if(edge>lo && edge<hi)values.add(edge);
  return [...values].sort((a,b)=>a-b);
}

export function discreteLaplacianCurvature(
  center:number,
  west:number,
  east:number,
  north:number,
  south:number,
  dW=200,
  dE=200,
  dN=200,
  dS=200,
  scale=0.006,
):number{
  const d2x=dW>0&&dE>0?(2*((east-center)/dE-(center-west)/dW))/(dW+dE):0;
  const d2z=dN>0&&dS>0?(2*((south-center)/dS-(center-north)/dN))/(dN+dS):0;
  return THREE.MathUtils.clamp((d2x+d2z)/scale,-1,1);
}

async function patchGeometry(box:Box, kyoto:Box, ground:Ground,fine:Grid[],current:()=>boolean) {
  const refineBoxes: {box:readonly [number,number,number,number];step:number}[] = [
    ...fine.map(g=>({box:g.meta.box,step:40})),
    {box:YOGO_REFINE_BOX,step:25},
  ];
  const overlap=refineBoxes.filter(({box:b})=>b[0]<box[2] && b[2]>box[0] && b[1]<box[3] && b[3]>box[1]);
  const xs=patchAxis(box[0],box[2],[kyoto[0],kyoto[2],BAY_HANDOFF.x],200,overlap.map(({box:b,step})=>[b[0],b[2],step] as const));
  const zs=patchAxis(box[1],box[3],[kyoto[1],kyoto[3],BAY_HANDOFF.z],200,overlap.map(({box:b,step})=>[b[1],b[3],step] as const));
  const pos=new Float32Array(xs.length*zs.length*3),uv=new Float32Array(xs.length*zs.length*2);
  const columns=xs.length,rows=zs.length,vertices=rows*columns;
  const indices=vertices>65535?new Uint32Array(6*(columns-1)*(rows-1)):new Uint16Array(6*(columns-1)*(rows-1));
  const normal=new Float32Array(vertices*3);
  const curvature=new Float32Array(vertices);
  let offset=0,minimum=Infinity,maximum=-Infinity,sliceStart=performance.now();
  const giveFrame=async()=>{
    await yieldFrameWork(performance.now()-sliceStart);
    sliceStart=performance.now();
    return current();
  };
  for(let j=0;j<rows;j++){
    for(let i=0;i<columns;i++){
      const k=j*columns+i,x=xs[i],z=zs[j],h=ground(x,z);
      pos[k*3]=x;pos[k*3+1]=h;pos[k*3+2]=z;
      uv[k*2]=(x-box[0])/(box[2]-box[0]);uv[k*2+1]=1-(z-box[1])/(box[3]-box[1]);
      minimum=Math.min(minimum,h);maximum=Math.max(maximum,h);
      if(i+1===columns || j+1===rows)continue;
      const inKyoto=x>=kyoto[0] && xs[i+1]<=kyoto[2] && z>=kyoto[1] && zs[j+1]<=kyoto[3];
      // Keep the SW corner inside Kyoto's outer bounds where Osaka Bay enters, so sea water continues seamlessly across z=36000.
      const osakaBayOverlap=xs[i+1]<=BAY_HANDOFF.x && zs[j]>=BAY_HANDOFF.z;
      if(inKyoto && !osakaBayOverlap)continue;
      indices.set([k,k+columns,k+1,k+1,k+columns,k+columns+1],offset);offset+=6;
    }
    if(!hasFrameBudget(performance.now()-sliceStart) && !await giveFrame())return null;
  }
  for(let j=0;j<rows;j++){
    const north=Math.max(0,j-1),south=Math.min(rows-1,j+1);
    for(let i=0;i<columns;i++){
      const west=Math.max(0,i-1),east=Math.min(columns-1,i+1);
      const dx=(pos[(j*columns+west)*3+1]-pos[(j*columns+east)*3+1])/(xs[east]-xs[west]);
      const dz=(pos[(north*columns+i)*3+1]-pos[(south*columns+i)*3+1])/(zs[south]-zs[north]);
      const inv=1/Math.hypot(dx,1,dz),k=(j*columns+i)*3;
      normal[k]=dx*inv;normal[k+1]=inv;normal[k+2]=dz*inv;
      curvature[j*columns+i]=discreteLaplacianCurvature(
        pos[(j*columns+i)*3+1],
        pos[(j*columns+west)*3+1],
        pos[(j*columns+east)*3+1],
        pos[(north*columns+i)*3+1],
        pos[(south*columns+i)*3+1],
        xs[i]-xs[west],
        xs[east]-xs[i],
        zs[j]-zs[north],
        zs[south]-zs[j],
      );
    }
    if(!hasFrameBudget(performance.now()-sliceStart) && !await giveFrame())return null;
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(pos,3));
  geometry.setAttribute('uv',new THREE.BufferAttribute(uv,2));
  geometry.setAttribute('normal',new THREE.BufferAttribute(normal,3));
  geometry.setAttribute('aCurvature',new THREE.BufferAttribute(curvature,1));
  geometry.setIndex(new THREE.BufferAttribute(indices.slice(0,offset),1));
  geometry.boundingSphere=new THREE.Box3(new THREE.Vector3(box[0],minimum,box[1]),new THREE.Vector3(box[2],maximum,box[3])).getBoundingSphere(new THREE.Sphere());
  releaseGeometryOnUpload(geometry, { skipBounds: true });
  return geometry;
}

export interface RegionalPhotoLayers {
  far: RegionalPhoto | null;
  wide: RegionalPhoto | null;
  mid: RegionalPhoto | null;
  close: RegionalPhoto | null;
  district: RegionalPhoto | null;
  inset: RegionalPhoto | null;
}

export interface KansaiBoundaryMask {
  texture: THREE.DataTexture;
  box: Box;
}

const KANSAI_BOUNDARY_WEST_LON = 134;
const KANSAI_BOUNDARY_SOUTH_LAT = 33.75;
const KANSAI_BOUNDARY_SCALE = 64;

/**
 * Convert the coarse N03 prefecture atlas (`prefectures.webp`, 160x136, R=25..29 interior Kansai,
 * R=250 border cell, R=0 outside) into a binary RedFormat mask (`255` = interior Kansai 5 prefectures,
 * `0` = outside / border overlap) oriented North-to-South (`v=0` at `minZ`, `v=1` at `maxZ`) to match
 * `nationwide-ground.ts`'s `uBoundaryTex` / `uBoundaryBox` sampling convention.
 */
export function buildKansaiBoundaryMask(coarseTex: THREE.Texture): KansaiBoundaryMask | null {
  const img = coarseTex.image as { width?: number; height?: number } | null | undefined;
  const w = img?.width ?? 0;
  const h = img?.height ?? 0;
  if (!w || !h) return null;

  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    ctx = c.getContext('2d', { willReadFrequently: true });
  } else if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    ctx = c.getContext('2d', { willReadFrequently: true });
  }
  if (!ctx) return null;

  try {
    ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
  } catch {
    // Cached boundary textures release their ImageBitmap on GPU upload; fall back to loadKansaiBoundaryMask().
    return null;
  }
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const bytes = new Uint8Array(w * h);
  // `prefectures.webp` stores South at file row 0 and North at file row h-1.
  // `decodedTexture` sets `flipY = false` when ImageBitmap already flipped Y (row 0 = North),
  // and `flipY = true` when using HTMLImageElement (row 0 = South -> needs vertical flip).
  const needsFlipY = coarseTex.flipY;
  for (let row = 0; row < h; row++) {
    const dstRow = needsFlipY ? h - 1 - row : row;
    const srcOff = row * w * 4;
    const dstOff = dstRow * w;
    for (let col = 0; col < w; col++) {
      const r = rgba[srcOff + col * 4];
      // Interior Kansai 5 prefectures (Shiga=25, Kyoto=26, Osaka=27, Hyogo=28, Nara=29) -> 255.
      // Outside (0) and 1.5 km border cells (250) -> 0 so nationwide terrain fills cleanly beneath
      // the surveyed 3 m prefecture seam without cracks (regional-ground wins via negative polygonOffset).
      bytes[dstOff + col] = r > 0 && r < 250 ? 255 : 0;
    }
  }

  const texture = new THREE.DataTexture(bytes, w, h, THREE.RedFormat);
  texture.unpackAlignment = 1;
  texture.flipY = false;
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;

  const nw = toLocal(KANSAI_BOUNDARY_SOUTH_LAT + h / KANSAI_BOUNDARY_SCALE, KANSAI_BOUNDARY_WEST_LON);
  const se = toLocal(KANSAI_BOUNDARY_SOUTH_LAT, KANSAI_BOUNDARY_WEST_LON + w / KANSAI_BOUNDARY_SCALE);
  return { texture, box: [nw.x, nw.z, se.x, se.z] };
}

let cachedBoundaryMaskPromise: Promise<KansaiBoundaryMask | null> | null = null;
/** Lightweight 3.5 KB Kansai 5-prefecture mask loader for nationwide streaming before full regional-ground loads. */
export function loadKansaiBoundaryMask(): Promise<KansaiBoundaryMask | null> {
  return (cachedBoundaryMaskPromise ??= decodedTexture('/kansai/borders/prefectures.webp', undefined, { keepBitmap: true })
    .then((tex) => {
      const mask = buildKansaiBoundaryMask(tex);
      tex.dispose();
      return mask;
    })
    .catch(() => {
      cachedBoundaryMaskPromise = null;
      return null;
    }));
}

const vertexShader = `
  attribute float aCurvature;
  varying vec2 vUv,vGeo;
  varying vec3 vWorld,vNormal;
  varying float vCurvature;
  void main(){
    vUv=uv; vGeo=position.xz; vNormal=normal; vCurvature=aCurvature;
    vec4 wp=modelMatrix*vec4(position,1.);
    vWorld=wp.xyz;
    gl_Position=projectionMatrix*viewMatrix*wp;
  }`;
const fragmentShader = `
  uniform sampler2D uPhoto,uFarPhoto,uWidePhoto,uMidPhoto,uClose,uDistrict,uInset,uPlanarTex,uCanopy;
  uniform vec4 uFarPhotoBox,uWidePhotoBox,uMidPhotoBox,uCloseBox,uDistrictBox,uInsetBox,uKyotoBox,uCanopyBox;
  uniform float uFarPhotoMatch,uWidePhotoMatch,uMidPhotoMatch,uCloseMatch,uGroundFar,uWaterSunVis,uPlanarMix,uPlanarPlaneY,uPlanarTol,uCanopyOn;
  uniform vec2 uWaterSunOrigin;
  uniform mat4 uPlanarVP;
  varying vec2 vUv,vGeo;
  varying vec3 vWorld,vNormal;
  varying float vCurvature;
  ${ENV_GLSL}
  ${SHADOW_GLSL}
  ${VALLEY_MIST_GLSL}
  ${SURFACE_WEATHER_GLSL}
  ${HOME_BOUNDARY}
  ${STREET_LAMPS_GLSL}
  ${WATER_WAKE_GLSL}
  ${districtSampling}
  vec2 orthophotoRoadContrast(float baseLuma,float photoLuma,float photoContrast){
    float denom=max(baseLuma+.045,.045);
    float localDetail=clamp(max(abs(photoLuma-baseLuma)/denom,photoContrast*1.8),0.,1.);
    float brightCorridor=smoothstep(.04,.34,(photoLuma-baseLuma)/denom);
    float darkStreet=smoothstep(.07,.36,(baseLuma-photoLuma)/denom)*smoothstep(.09,.20,baseLuma);
    return vec2(localDetail,clamp(brightCorridor+darkStreet*.65,0.,1.));
  }
  vec3 fadeHorizon(vec3 color,vec3 world){
    vec3 delta=world-cameraPosition;
    float radialDist=length(delta);
    vec3 vDir=delta/max(radialDist,1e-4);
    float directSun=clamp(dot(uSunLight,vec3(.333))*1.4,0.,1.);
    float midAerial=smoothstep(6500.,26000.,radialDist)*(1.-uCity)*directSun;
    if(midAerial>.005){
      float sunDot=max(dot(vDir,uSunDir),0.);
      float s2=sunDot*sunDot;
      float sunMie=s2*s2*s2*smoothstep(-.04,.28,uSunDir.y);
      vec3 mieCol=uHorizon+uSunLight*.34;
      color=mix(color,mieCol,clamp(midAerial*sunMie*.18,0.,.18));
    }
    float fade=smoothstep(uGroundFar*.84,uGroundFar,radialDist);
    return fade>0.?mix(color,skyBackground(vDir),fade):color;
  }
  vec2 stokesWave(vec2 p,vec2 dir,float k,float spd,float amp){
    float ph=dot(p,dir)*k-uTime*spd;
    return dir*((-sin(ph)-.34*sin(2.*ph))*amp);
  }
  vec2 seaWaveGrad(vec2 p,vec2 drift,float fine,float med,float broad,float macro){
    const mat2 R0=mat2(.90,-.435,.435,.90);
    const mat2 R1=mat2(.80,-.60,.60,.80);
    const mat2 R2=mat2(.54,.84,-.84,.54);
    const mat2 R3=mat2(-.38,.925,-.925,-.38);
    // Smooth domain-warp so rolling ocean swells & mirror wave facets bend organically without scanline grain
    vec2 warp=vec2(vnoise(p*.011+drift*.08),vnoise(p*.011-drift*.07+13.7))-.5;
    vec2 q0=p+warp*14.5;
    vec2 g=vec2(0.);
    if(macro>.001){
      // 76 m & 44 m sculpted coherent ocean swells that bend silky sky/cloud reflections organically
      g+=stokesWave(q0,vec2(.84,-.54),.082,.82,.056*macro);
      g+=stokesWave(q0,vec2(.54,-.84),.142,1.02,.052*macro);
      vec2 m0=vnoiseD(R0*(q0*.015)*vec2(1.,2.1)+drift*.16).yz;
      g+=((m0*vec2(1.,2.1))*R0)*(.056*macro);
    }
    if(broad>.001){
      // 23 m & 13 m bold rolling directional wave ridges (clean sculpted water, zero sandpaper grain)
      g+=stokesWave(q0,vec2(.74,-.67),.272,1.32,.056*broad);
      g+=stokesWave(q0,vec2(.95,-.31),.472,1.62,.042*broad);
      vec2 b1=vnoiseD(R1*(q0*.038)*vec2(1.,2.1)+drift*.30).yz;
      g+=((b1*vec2(1.,2.1))*R1)*(.054*broad);
      vec2 b2=vnoiseD(R2*(q0*.082)*vec2(1.,1.7)-drift*.38+9.4).yz;
      g+=((b2*vec2(1.,1.7))*R2)*(.042*broad);
    }
    if(med>.001){
      g+=stokesWave(q0,vec2(.42,-.91),.82,2.05,.030*med);
      g+=(vnoiseD(R3*(q0*.20)+drift*.68+24.1).yz*R3)*(.040*med);
    }
    if(fine>.001){
      g+=(vnoiseD(R1*(p*.50)-drift*1.16+47.1).yz*R1)*(.032*fine);
    }
    return g;
  }
  vec3 renderSea(vec3 wp,float fp,float csh){
    vec2 q=wp.xz;
    float macro=1.-smoothstep(8.,62.,fp);
    float broad=1.-smoothstep(3.5,32.,fp);
    float med=1.-smoothstep(.7,13.,fp);
    float fine=1.-smoothstep(.12,3.2,fp);
    vec2 drift=vec2(uTime*.36,uTime*.25);
    // Broad sweeping glassy wind-slick corridors (mirroring azure sky & white clouds) vs wind-ruffled chop bands
    const mat2 RW=mat2(.82,-.57,.57,.82);
    vec2 wq=RW*q;
    float wWarp=(vnoise(wq*.00024+vec2(uTime*.004,-uTime*.003))-.5)*620.;
    float windLane=vnoise((wq+vec2(0.,wWarp))*vec2(.00032,.00115)+vec2(uTime*.008,-uTime*.005));
    float windDetail=vnoise(wq*vec2(.0011,.0034)-vec2(uTime*.011,uTime*.008)+5.3);
    float windSlick=smoothstep(.30,.70,windLane*.68+windDetail*.32);
    float gust=mix(1.22,.18,windSlick);
    vec2 slope=seaWaveGrad(q,drift,fine,med,broad,macro)*gust;
    vec3 wake=evalWaterWake(q,uTime);
    slope+=wake.yz;
    // Subpixel wave-slope variance (matched to nationwide-ground.ts ocean realism)
    float slopeVar=((1.-fine)*.0016+(1.-med)*.0032+(1.-broad)*.0046+(1.-macro)*.0028)*(gust*gust);
    float sig=sqrt(max(slopeVar,1e-6));
    vec3 view=normalize(wp-cameraPosition);
    vec3 V=-view;
    float viewElev=max(V.y,.004);
    float hvLen=length(V.xz);
    vec2 hv=hvLen>1e-3?(V.xz/hvLen):vec2(0.);
    vec2 effSlope=slope+hv*(slopeVar/(viewElev+1.2*sig));
    vec3 n=normalize(vec3(effSlope.x,1.,effSlope.y));
    vec3 r=reflect(view,n);
    r.y=clamp(abs(r.y)+.012,.006,1.);
    vec3 rn=normalize(r);
    float facing=clamp(dot(V,n),0.,1.);
    float fres=.038+mix(.82,.98,windSlick)*pow(max(1.-min(facing+.24*sig,1.),1e-5),3.5);
    // Real-time live sky + luminous volumetric cloud-deck mirror reflection (1:1 synced to uCloudShadowColumns)
    float surfRough=clamp(sig*2.4+(1.-windSlick)*.28,0.,1.);
    vec3 sky=reflectSkyAndClouds(rn,wp,surfRough);
    float softCsh=mix(.34,1.,csh);
    float localOcc=1.-smoothstep(4500.,14000.,length(q-uWaterSunOrigin));
    float sunVis=mix(1.,clamp(uWaterSunVis,0.,1.),localOcc);
    float directVis=softCsh*sunVis;
    float sunSpark=directVis*(1.+.38*smoothstep(.64,.96,directVis)*uSunbreak);
    float az=atan(rn.x,rn.z);
    float ridge=.034+.028*vnoise(vec2(az*3.2+q.x*.00003,q.y*.00003+3.7));
    float sill=1.-smoothstep(ridge*.6,ridge*1.15+.015,rn.y);
    vec3 shoreCol=vec3(.048,.064,.080)*(skyLight(vec3(0.,.7,.7))+uSunLight*max(uSunDir.y,0.)*.5*directVis);
    if(uCity>.01){
      float glow=exp(-rn.y*16.)*(.45+.55*vnoise(vec2(az*12.+q.x*.0003,q.y*.0003)));
      shoreCol+=vec3(1.,.64,.32)*glow*uCity*.24;
    }
    vec3 envRefl=mix(sky,shoreCol,sill*.34);
    if(uPlanarMix>.001){
      vec4 reflClip=uPlanarVP*vec4(wp.x,uPlanarPlaneY,wp.z,1.);
      if(reflClip.w>.01){
        vec2 baseUv=(reflClip.xy/max(reflClip.w,.0001))*.5+.5;
        vec2 uv=clamp(baseUv+slope*.24,vec2(.004),vec2(.996));
        vec3 refl=textureLod(uPlanarTex,uv,0.).rgb;
        bool ok=refl.r<1e20 && refl.g<1e20 && refl.b<1e20 && refl.r>-1e20 && refl.g>-1e20 && refl.b>-1e20;
        if(ok && !any(isnan(refl))){
          refl=clamp(refl,0.,2000.);
          vec2 edge=min(baseUv,1.-baseUv);
          float edgeFade=smoothstep(0.,.06,min(edge.x,edge.y));
          float planeFade=1.-smoothstep(uPlanarTol*.3,uPlanarTol,abs(wp.y-uPlanarPlaneY));
          float distFade=1.-smoothstep(6000.,18000.,length(wp-cameraPosition));
          float chopSoften=mix(1.,.72,clamp(length(slope)*3.8+sig*3.2,0.,1.));
          envRefl=mix(envRefl,refl,clamp(uPlanarMix*edgeFade*planeFade*distFade*chopSoften,0.,.96));
        }
      }
    }
    // Pure-ALU surveyed shoreline distance for KIX Island 1, Island 2 & Kobe Airport seawall surf foam (0 extra owner() calls -> instant FXC compile!)
    vec2 k1d=vGeo-vec2(-47055.,63937.);
    vec2 k1p=vec2(dot(k1d,vec2(.775,-.632)),dot(k1d,vec2(.632,.775)));
    float k1MaxCSea=mix(162.,244.,clamp((abs(k1p.x)-1340.)/350.,0.,1.));
    float dK1=length(max(max(vec2(-2116.,-996.)-k1p,k1p-vec2(2232.,k1MaxCSea)),vec2(0.)));
    vec2 k2d=vGeo-vec2(-48967.,62538.);
    vec2 k2p=vec2(dot(k2d,vec2(.775,-.632)),dot(k2d,vec2(.632,.775)));
    float k2MaxCSea=mix(462.,1090.,smoothstep(-500.,-200.,k2p.x));
    float dK2=length(max(max(vec2(-2376.,-168.)-k2p,k2p-vec2(2540.,k2MaxCSea)),vec2(0.)));
    vec2 ukd=vGeo-vec2(-48893.,41148.);
    vec2 ukp=vec2(dot(ukd,vec2(.996,-.094)),dot(ukd,vec2(.094,.996)));
    float ukMinCSea=max(mix(-915.,-310.,clamp((-905.-ukp.x)/447.,0.,1.)),mix(-915.,-140.,clamp((ukp.x-1210.)/230.,0.,1.)));
    float dUk=length(max(max(vec2(-1352.,ukMinCSea)-ukp,ukp-vec2(1440.,165.)),vec2(0.)));
    float dIsland=min(dK1,min(dK2,dUk));
    float nearSeawall=1.-smoothstep(0.,110.,dIsland);

    vec3 ambient=skyLight(vec3(0.,1.,0.))+uSunLight*max(uSunDir.y,0.)*(directVis+.18*sunSpark);
    float seaUnresolved=clamp((1.-fine)*.18+(1.-med)*.32+(1.-broad)*.32+(1.-macro)*.18,0.,1.);
    // Deep saturated photographic Japanese coastal marine teal-navy (contrasts cleanly with bright silver-blue sky reflections!)
    vec3 waterBase=mix(vec3(.004,.024,.036),vec3(.011,.048,.058),nearSeawall*.72);
    float facetLit=clamp(dot(n,uSunDir),0.,1.);
    float slopeView=clamp(dot(slope,hv)*2.8,-.56,.68);
    float waveRelief=.44+.84*facetLit+.42*slopeView;
    vec3 waterBody=waterBase*ambient*waveRelief;
    float seaFres=fres*mix(1.,.86,seaUnresolved*(1.-windSlick*.70));
    // Lustrous liquid sky/cloud reflection in calm slick lanes vs deep marine troughs in cloud-shadowed chop (no ice-floe clipping!)
    vec3 seaRefl=envRefl*mix(.64,1.03,directVis)*mix(.88,1.02,windSlick);
    vec3 col=mix(waterBody,seaRefl,seaFres);
    // Sunlit emerald-teal forward translucency on rolling wave crests
    float seaSss=pow(max(dot(view,uSunDir),0.),4.)*(1.-facing)*smoothstep(.02,.35,uSunDir.y)*directVis*(1.-seaUnresolved*.45);
    col+=vec3(.012,.092,.096)*uSunLight*seaSss*.48;
    // Subtle wind-aligned whitecap flecks & delicate Langmuir foam streaks on choppy wave crests
    float crestSlope=length(slope);
    float streakMask=smoothstep(.64,.88,vnoise(wq*vec2(.012,.095)+drift*.35))*smoothstep(.35,.78,vnoise(q*.055-drift*.55));
    float capNoise=vnoise(q*.052+drift*.85)*vnoise(q*.15-drift*.95+7.3);
    float whitecap=max(smoothstep(.15,.30,crestSlope)*smoothstep(.24,.54,capNoise),streakMask*.45)*(1.-windSlick*.88)*(1.-smoothstep(2.2,16.,fp));
    // Crisp breaking surf foam collar hugging the surveyed KIX & Kobe Airport seawalls
    float surfBand=1.-smoothstep(2.,34.,dIsland);
    float surfWave=.5+.5*sin(dIsland*.32-uTime*2.0+vnoise(q*.06)*4.4);
    float surfFoam=surfBand*smoothstep(.18,.76,surfWave*(.72+.48*vnoise(q*.12-drift*.4)))*(1.-smoothstep(6.,38.,fp));
    float foamAmt=clamp(whitecap*.38+surfFoam*.90,0.,.90);
    if(foamAmt>.005){
      vec3 foamCol=vec3(.92,.95,.98)*(ambient*.92+uMoonLight*.45);
      col=mix(col,foamCol,foamAmt);
    }
    float sunDot=max(dot(rn,uSunDir),0.);
    float moonDot=max(dot(rn,uMoonDir),0.);
    float seaTight=mix(190.,58.,seaUnresolved),seaBroad=mix(26.,16.,seaUnresolved);
    float seaTightGain=mix(1.,.44,seaUnresolved),seaBroadGain=mix(1.,1.25,seaUnresolved);
    float lowSun=(1.-smoothstep(.03,.34,uSunDir.y))*smoothstep(-.03,.015,uSunDir.y);
    vec3 hSunRaw=uSunDir-view;
    float hSunLen=length(hSunRaw);
    vec3 hSun=hSunLen>1e-4?(hSunRaw/hSunLen):vec3(0.);
    vec2 dSlopeS=hSun.xz/max(hSun.y,.06)-effSlope;
    float sigma2S=max(mix(.0016,.0105,seaUnresolved)*(.55+.65*gust),slopeVar*1.40);
    float sunGlitMask=smoothstep(-.02,.03,uSunDir.y)*smoothstep(.04,.14,hSun.y);
    float brunetonSun=sunGlitMask*exp(-.5*dot(dSlopeS,dSlopeS)/max(sigma2S,1e-4))*min(1.55,.0024/max(sigma2S,1e-4));
    float glitterPath=brunetonSun*(.92+1.18*lowSun);
    col+=uSunLight*sunSpark*(pow(sunDot,seaTight)*(.36*seaTightGain)+pow(sunDot,seaBroad)*(.105*seaBroadGain)+glitterPath);
    vec3 hMoonRaw=uMoonDir-view;
    float hMoonLen=length(hMoonRaw);
    vec3 hMoon=hMoonLen>1e-4?(hMoonRaw/hMoonLen):vec3(0.);
    vec2 dSlopeM=hMoon.xz/max(hMoon.y,.06)-effSlope;
    float moonGlitMask=smoothstep(-.02,.03,uMoonDir.y)*smoothstep(.04,.14,hMoon.y);
    float brunetonMoon=moonGlitMask*exp(-.5*dot(dSlopeM,dSlopeM)/max(sigma2S,1e-4))*min(1.55,.0024/max(sigma2S,1e-4));
    col+=uMoonLight*(pow(moonDot,seaTight)*(.95*seaTightGain)+pow(moonDot,seaBroad)*(.28*seaBroadGain)+brunetonMoon*2.15);
    if(wake.x>.005){
      vec3 wakeLit=vec3(.86,.91,.95)*(ambient+uMoonLight*.65);
      col=mix(col,wakeLit,wake.x*.86);
    }
    return col;
  }
  void main(){
    // Evaluate screen-space derivatives and sun shadow in uniform control flow before any discard/return.
    vec3 n=normalize(vNormal);
    float sh=sunShadow(vWorld,n);
    float groundFp=max(length(dFdx(vWorld.xz)),length(dFdy(vWorld.xz)));
    vec2 geoDx=dFdx(vGeo),geoDy=dFdy(vGeo);
    vec4 photo=texture2D(uPhoto,vUv);
    float photoBaseLuma=dot(photo.rgb,vec3(.2126,.7152,.0722));
    float photoContrast=length(vec2(dFdx(photoBaseLuma),dFdy(photoBaseLuma)));
    int prefectureCode=owner(vGeo);
    // South-west of the bay handoff this ground replaces Kyoto's terrain outright, land and sea alike.
    bool handoff=vGeo.x<${BAY_HANDOFF.x}. && vGeo.y>${BAY_HANDOFF.z}.;
    bool insideKyoto=!handoff && vGeo.x>=uKyotoBox.x && vGeo.y>=uKyotoBox.y && vGeo.x<=uKyotoBox.z && vGeo.y<=uKyotoBox.w;
    // Inside Osaka Bay every prefectureCode==0 pixel is sea; never discard along coarse 50 m ground-patch
    // alpha fringes around KIX, Kobe Airport, Port Island, or Yumeshima seawalls. Harbour basins inside
    // municipal limits come from osaka-water.bin. A sea-level height test is not used: the DEM over
    // water interpolates across each triangle, so it drew the triangles as a saw-tooth of sea and photo.
    bool inOsakaBay=vGeo.x>-72000. && vGeo.x<-19500. && vGeo.y>28500. && vGeo.y<76000.;
    bool sea=prefectureCode==0 && (inOsakaBay || (photo.a>=.18 && (photo.a<.62 || insideKyoto)));
    if(!sea){
      if(photo.a<.18 && !inOsakaBay)discard;
      if(prefectureCode==0 || insideKyoto)discard;
    }
    vec3 lit=vec3(0.);
    vec3 emit=vec3(0.);
    if(sea){
      lit=renderSea(vWorld,groundFp,sh);
    } else {
    vec3 baseLow=textureGrad(uPhoto,vUv,vec2(.010,0.),vec2(0.,.010)).rgb;
    photo.rgb=overlayMatched(photo.rgb,uFarPhoto,uFarPhotoBox,vGeo,.12,baseLow,uFarPhotoMatch,geoDx,geoDy);
    photo.rgb=overlayMatched(photo.rgb,uWidePhoto,uWidePhotoBox,vGeo,.12,baseLow,uWidePhotoMatch,geoDx,geoDy);
    photo.rgb=overlayMatched(photo.rgb,uDistrict,uDistrictBox,vGeo,.14,baseLow,.78,geoDx,geoDy);
    photo.rgb=overlayMatched(photo.rgb,uInset,uInsetBox,vGeo,.12,baseLow,.55,geoDx,geoDy);
    photo.rgb=overlayMatched(photo.rgb,uMidPhoto,uMidPhotoBox,vGeo,.12,baseLow,uMidPhotoMatch,geoDx,geoDy);
    photo.rgb=overlayMatched(photo.rgb,uClose,uCloseBox,vGeo,mix(.10,.14,uCloseMatch),baseLow,uCloseMatch,geoDx,geoDy);
    // Exact runway-aligned island footprints for Kobe Airport & KIX (keeps low-elevation runways/aprons
    // solidly dry and suppresses procedural streetlamps on airfields, while offshore KIX relies on its
    // surveyed 3 m seawall boundary in owner() so no color-threshold noise chews into the islands or channel).
    vec2 ukbD = vGeo - vec2(-48893., 41148.);
    float ukbAlong = dot(ukbD, vec2(.996, -.094));
    float ukbAcross = dot(ukbD, vec2(.094, .996));
    float ukbMinC = max(mix(-915., -310., clamp((-905. - ukbAlong) / 447., 0., 1.)), mix(-915., -140., clamp((ukbAlong - 1210.) / 230., 0., 1.)));
    bool onKobeIsland = ukbAlong > -1440. && ukbAlong < 1490. && ukbAcross > ukbMinC - 40. && ukbAcross < 190.;
    vec2 kix1D = vGeo - vec2(-47055., 63937.);
    float kix1Along = dot(kix1D, vec2(.775, -.632));
    float kix1Across = dot(kix1D, vec2(.632, .775));
    bool onKix1 = kix1Along > -2260. && kix1Along < 2360. && kix1Across > -1060. && kix1Across < 280.;
    vec2 kix2D = vGeo - vec2(-48967., 62538.);
    float kix2Along = dot(kix2D, vec2(.775, -.632));
    float kix2Across = dot(kix2D, vec2(.632, .775));
    bool onKix2 = kix2Along > -2420. && kix2Along < 2620. && kix2Across > -360. && kix2Across < 1120.;
    vec3 albedo=surveyedGroundAlbedo(photo.rgb);
    if(uCity>.01){
      // Compress midday-baked pale concrete/roof glare at night so Uji, Otsu, Kusatsu, and Shiga
      // match Kyoto's deep nocturnal ground value with zero muddy beige patches or seam step.
      float albLuma=dot(albedo,vec3(.2126,.7152,.0722));
      float albChroma=max(albedo.r,max(albedo.g,albedo.b))-min(albedo.r,min(albedo.g,albedo.b));
      float paleGround=(1.-smoothstep(.03,.14,albChroma))*smoothstep(.11,.34,albLuma);
      float kyotoGap=length(max(max(uKyotoBox.xy-vGeo,vGeo-uKyotoBox.zw),vec2(0.)));
      float nightSqueeze=mix(.35,.62,smoothstep(0.,1800.,kyotoGap));
      albedo*=1.-nightSqueeze*paleGround*uCity;
    }
    float distCam=length(vWorld-cameraPosition);
    vec2 canScale=1./max(uCanopyBox.zw-uCanopyBox.xy,vec2(1.));
    vec2 canUv=(vGeo-uCanopyBox.xy)*canScale;
    float inCanopy=step(0.,canUv.x)*step(canUv.x,1.)*step(0.,canUv.y)*step(canUv.y,1.);
    float mappedForest=textureGrad(uCanopy,clamp(canUv,0.,1.),geoDx*canScale,geoDy*canScale).r*uCanopyOn*inCanopy;
    float farForest=(onKobeIsland||onKix1||onKix2)?0.:smoothstep(.18,.55,mappedForest)*smoothstep(850.,3400.,distCam);
    float evgF=-1.;
    if(farForest>.001){
      float grove=smoothstep(.30,.70,vnoise(vGeo*.004545)*.72+vnoise(vGeo*.01333)*.28);
      evgF=clamp(grove*.48+smoothstep(180.,580.,vWorld.y)*.34+(1.-smoothstep(-.32,.18,n.z))*.16,.06,.94);
      float patchTone=vnoise(vGeo*.009+2.7);
      vec3 conAlb=vec3(.026,.072,.030);
      vec3 decAlb=vec3(.052,.118,.034);
      if(uSpring>.001)decAlb=mix(decAlb,vec3(.092,.115,.052),uSpring*.45);
      if(uSummer>.001){
        conAlb=mix(conAlb,vec3(.022,.084,.026),uSummer);
        decAlb=mix(decAlb,vec3(.042,.138,.026),uSummer);
      }
      if(uAutumn>.001){
        conAlb=mix(conAlb,conAlb*vec3(1.04,.97,.88),uAutumn*.25);
        decAlb=mix(decAlb,mix(vec3(.22,.042,.013),vec3(.34,.148,.023),patchTone),uAutumn*.72);
      }
      conAlb=mix(conAlb,vec3(.018,.054,.022),uSnow);
      decAlb=mix(decAlb,mix(vec3(.038,.028,.020),vec3(.062,.046,.033),patchTone),uSnow);
      float m1=mix(.5,vnoise(vGeo*.045+3.1),1.-smoothstep(6.,22.,groundFp));
      float m2=mix(.5,vnoise(vGeo*.014+11.7),1.-smoothstep(18.,65.,groundFp));
      vec3 canopyAlb=mix(decAlb,conAlb,evgF)*(.84+.32*(m1*.55+m2*.45));
      albedo=mix(albedo,canopyAlb,farForest*mix(.45,.78,smoothstep(2600.,11000.,distCam)));
    }
    // Multiscale triplanar rock strata & steep-slope micro-normal relief on Kansai mountain cliffs
    // (Rokko, Hiei, Arashiyama outer gorge, Ikoma, Biwa mountain rim — zero extra draw calls).
    float cliffSlope=(onKobeIsland||onKix1||onKix2)?0.:(1.-smoothstep(.46,.80,n.y))*(1.-smoothstep(10000.,24000.,distCam));
    if(cliffSlope>.005){
      float triW=smoothstep(.35,.65,abs(n.x)/max(abs(n.x)+abs(n.z),1e-4));
      float strataBroad=mix(vnoise(vec2(vGeo.x*.024,vWorld.y*.044)),vnoise(vec2(vGeo.y*.024,vWorld.y*.044)),triW);
      float fineFade=1.-smoothstep(5.,26.,groundFp);
      float strataFine=mix(.5,mix(
        vnoise(vec2(vGeo.x*.088+7.3,vWorld.y*.135+strataBroad*1.4)),
        vnoise(vec2(vGeo.y*.088+7.3,vWorld.y*.135+strataBroad*1.4)),
        triW),fineFade);
      float crack=mix(.5,vnoise(vec2((vGeo.x+vGeo.y)*.055+3.7,vWorld.y*.026)),fineFade);
      float highAlt=smoothstep(1150.,2100.,vWorld.y);
      vec3 graniteCol=mix(vec3(.138,.134,.125),vec3(.232,.222,.206),strataBroad*.58+strataFine*.42);
      vec3 basaltCol=mix(vec3(.086,.078,.074),vec3(.168,.146,.132),strataBroad*.55+strataFine*.45);
      vec3 cliffCol=mix(graniteCol,basaltCol,highAlt)*(.74+.44*strataFine)*mix(.76,1.06,smoothstep(.20,.56,crack));
      float photoGreen=smoothstep(.005,.034,photo.g-max(photo.r,photo.b*.92));
      float vegKeep=max(photoGreen,mappedForest)*smoothstep(.54,.78,n.y);
      float rockAmt=cliffSlope*(1.-vegKeep*.72)*.76;
      albedo=mix(albedo,cliffCol,rockAmt);
      vec3 tanRaw=cross(n,abs(n.y)<.95?vec3(0.,1.,0.):vec3(1.,0.,0.));
      float tanLen=length(tanRaw);
      if(tanLen>1e-4){
        vec3 tanDir=tanRaw/tanLen;
        vec3 bitanDir=cross(tanDir,n);
        n=normalize(n+(bitanDir*((strataFine-.5)*.46)+tanDir*((crack-.5)*.30))*(rockAmt*fineFade*.34));
      }
    }
    float snowCover=0.;
    float snowSheenCover=0.;
    // Pure-ALU dark basalt/tetrapod seawall perimeter rim hugging exact chamfered KIX 1/2 & Kobe outlines (0 extra owner() calls!)
    float islandSeawall=0.;
    if(onKix1||onKix2||onKobeIsland){
      float k1MaxC=mix(162.,244.,clamp((abs(kix1Along)-1340.)/350.,0.,1.));
      float k2MaxC=mix(462.,1090.,smoothstep(-500.,-200.,kix2Along));
      float eK1=min(min(kix1Along+2116.,2232.-kix1Along),min(kix1Across+996.,k1MaxC-kix1Across));
      float eK2=min(min(kix2Along+2376.,2540.-kix2Along),min(kix2Across+168.,k2MaxC-kix2Across));
      float eUk=min(min(ukbAlong+1352.,1440.-ukbAlong),min(ukbAcross-ukbMinC,165.-ukbAcross));
      float inEdge=onKix1?eK1:(onKix2?eK2:eUk);
      float outerBand=1.-smoothstep(14.,24.,inEdge);
      float copingBand=(1.-smoothstep(24.,38.,inEdge))*(1.-outerBand);
      if(outerBand>.005||copingBand>.005){
        float riprap=vnoise(vGeo*.22)*.6+vnoise(vGeo*.55+7.1)*.4;
        vec3 darkArmor=vec3(.032,.036,.042)*(.70+.58*riprap);
        vec3 wallCoping=vec3(.11,.118,.126)*(.85+.30*riprap);
        albedo=mix(albedo,wallCoping,copingBand*.62);
        albedo=mix(albedo,darkArmor,outerBand*.95);
        islandSeawall=clamp(outerBand+copingBand*.45,0.,1.);
      }
    }
    // Wave O: zero-tap curvature ridge-crest (+lift) vs valley-gully (-shade) relief on Kansai mountain vistas
    // Note: discreteLaplacianCurvature is NEGATIVE on convex ridges and POSITIVE in concave valleys -> negate!
    float ridgeReliefMask=(onKobeIsland||onKix1||onKix2)?0.:smoothstep(1600.,6000.,distCam)*(1.-smoothstep(.88,.98,n.y));
    if(ridgeReliefMask>.01){
      float curvClamp=clamp(-vCurvature*2.4,-1.,1.);
      albedo*=1.+curvClamp*.095*ridgeReliefMask;
    }
    // Photorealistic botanical park lawn & grass turf micro-detail (Grand Green Osaka, Nara Park, riverbanks)
    float lawnChroma=max(photo.r,max(photo.g,photo.b))-min(photo.r,min(photo.g,photo.b));
    float lawnPhotoGreen=smoothstep(.010,.085,photo.g-max(photo.r*1.02,photo.b*1.08))
                        *smoothstep(.022,.095,lawnChroma)
                        *(1.-smoothstep(.22,.42,dot(photo.rgb,vec3(.333))));
    float lawnGreen=max(lawnPhotoGreen,mappedForest*.55);
    float parkLawnMask=(onKobeIsland||onKix1||onKix2)?0.
      :smoothstep(.05,.72,lawnGreen)
      *smoothstep(.80,.94,n.y)
      *(1.-farForest*.75)
      *(1.-smoothstep(450.,1800.,distCam));
    if(parkLawnMask>.005){
      float grassMacro=vnoise(vGeo*.045+vec2(3.7,9.1));
      float grassSwath=vnoise(vGeo*.017+vec2(14.3,-5.2));
      float turfPatch=grassMacro*.64+grassSwath*.36;
      vec3 mossOlive=vec3(.88,.96,.85);
      vec3 sunlitEmerald=vec3(.96,1.07,.88);
      vec3 cloverEarth=vec3(1.03,.99,.89);
      vec3 lawnTint=turfPatch<.55
        ?mix(mossOlive,sunlitEmerald,turfPatch/.55)
        :mix(sunlitEmerald,cloverEarth,(turfPatch-.55)/.45);
      float turfFineVis=1.-smoothstep(.18,.85,groundFp);
      float turfMicroVis=1.-smoothstep(.07,.36,groundFp);
      float tuft1=turfFineVis>.005?vnoise(vGeo*1.65+vec2(2.3,5.7)):.5;
      float tuft2=turfMicroVis>.005?vnoise(vGeo*4.2+vec2(11.9,3.1)):.5;
      float tuft1X=turfFineVis>.005?vnoise(vGeo*1.65+vec2(2.65,5.7)):tuft1;
      float tuft1Z=turfFineVis>.005?vnoise(vGeo*1.65+vec2(2.3,6.05)):tuft1;
      float tuftGrain=mix(1.,.86+.20*tuft1+.10*tuft2,turfFineVis*.85);
      float dryLawnMask=parkLawnMask*(1.-uSnow*uSnowLatScale*.78);
      albedo*=mix(vec3(1.),lawnTint*tuftGrain,dryLawnMask);
      vec2 turfSlope=vec2(tuft1-tuft1X,tuft1-tuft1Z)*(1.15*turfFineVis)
                    +vec2(tuft2-.5,grassMacro-.5)*(.32*turfMicroVis);
      n=normalize(n+vec3(turfSlope.x,0.,turfSlope.y)*(dryLawnMask*.42));
    }
    if(uSnow>.001){
      vec3 geoPos=vec3(vGeo.x,vWorld.y,vGeo.y);
      snowCover=snowCoverAt(n,geoPos,vCurvature);
      if(onKix1||onKix2||onKobeIsland){
        // Crisp winter snow blanket across grassy runway shoulders & unpaved infields while keeping
        // plowed concrete aprons, cargo yards, perimeter roads & black basalt seawalls starkly contrasted!
        float effS=uSnow*uSnowLatScale;
        float islandLuma=dot(photo.rgb,vec3(.2126,.7152,.0722));
        float greenTurf=smoothstep(-.008,.025,photo.g-max(photo.r,photo.b*.94));
        float darkTarmac=1.-smoothstep(.10,.26,islandLuma);
        float kix1Turf=(onKix1 && kix1Across>-295. && kix1Across<148.) ? 1. : 0.;
        float kix2Turf=(onKix2 && kix2Across>-148. && kix2Across<295.) ? 1. : 0.;
        float ukbTurf=(onKobeIsland && ukbAcross>-225. && ukbAcross<148.) ? 1. : 0.;
        float unpavedTurf=clamp(max(greenTurf,max(kix1Turf,max(kix2Turf,ukbTurf))*(1.-darkTarmac*.85)),0.,1.);
        float driftMottle=.84+.16*vnoise(vGeo*.025+3.7);
        float kixSnow=clamp(effS*mix(.14,.88,unpavedTurf)*(1.-darkTarmac*.62)*driftMottle,0.,.92)*(1.-islandSeawall*.95);
        snowCover=max(snowCover,kixSnow);
      }
      snowCover*=mix(1.,mix(.28,.11,max(evgF,0.)),farForest);
      snowSheenCover=snowCover*(1.-farForest*.78);
      albedo=snowMixAlbedo(albedo,geoPos,snowCover);
    }
    lit=shade(albedo,n,vWorld,sh);
    if(parkLawnMask>.005 && uSunDir.y>-.02 && uCity<.85){
      vec3 turfViewDelta=cameraPosition-vWorld;
      vec3 viewDir=turfViewDelta/max(length(turfViewDelta),1e-4);
      float g=clamp(1.0-max(dot(viewDir,n),0.0),0.0,1.0);
      float g3=g*g*g;
      float sDot=max(dot(-viewDir,uSunDir),0.0);
      float sDot3=sDot*sDot*sDot;
      float grassGrazing=g3*sDot3;
      float goldenLow=smoothstep(-.02,.08,uSunDir.y)*(1.-smoothstep(.18,.58,uSunDir.y));
      float sheenVis=parkLawnMask*(.28+.72*sh)*(1.-snowCover*.92)*(1.-uCity*.85);
      vec3 turfSheenCol=vec3(.82,.78,.42)*min(albedo.g*2.5,.45);
      lit+=uSunLight*turfSheenCol*grassGrazing*sheenVis*0.14*(.58+.42*goldenLow);
    }
    if(uSnow>.001)lit=applySnowShading(lit,n,vWorld,sh,snowSheenCover);
    if(uWetness>.004)lit=applySurfaceRainWeather(lit,albedo,n,vWorld,sh,snowCover);
    float nightGround=smoothstep(.18,.66,uCity);
    if(nightGround>.001){
      // Photorealistic orthophoto-driven urban night lights across Kansai (Uji, Otsu, Seta, Kusatsu,
      // Moriyama, Hirakata, Nara, Osaka, Kobe), suppressing forested slopes, farmland, rivers, and
      // active airport airfields (KIX, Kobe Airport, Itami) with zero axis-aligned artificial grids or dot wallpaper.
      vec2 itmD = vGeo - vec2(-29138., 24612.);
      float itmAlong = dot(itmD, vec2(-.706, -.708));
      float itmAcross = dot(itmD, vec2(.708, -.706));
      bool inItamiAirfield = itmAlong > -1720. && itmAlong < 2120. && itmAcross > -180. && itmAcross < 680.;
      float airfieldMask = (onKix1 || onKix2 || onKobeIsland || inItamiAirfield) ? 0. : 1.;
      float green=smoothstep(.005,.034,photo.g-max(photo.r,photo.b*.92));
      float luma=dot(photo.rgb,vec3(.2126,.7152,.0722));
      float baseLuma=dot(baseLow,vec3(.2126,.7152,.0722));
      float chroma=max(photo.r,max(photo.g,photo.b))-min(photo.r,min(photo.g,photo.b));
      float neutral=1.-smoothstep(.026,.125,chroma);
      // Suppress open water/rivers (cool dark blue-teal), dark conifer/olive mountain canopy, and bare soil.
      float waterLike=smoothstep(.008,.032,photo.b-photo.r)*(1.-smoothstep(.08,.18,luma));
      float oliveForest=smoothstep(-.004,.016,photo.g-photo.b*1.02)*(1.-smoothstep(.11,.21,luma));
      float bareSoil=smoothstep(.028,.090,photo.r-photo.b)*smoothstep(.012,.050,photo.g-photo.b);
      float canopyClear=1.-smoothstep(.16,.46,mappedForest);
      float inTamba=1.-smoothstep(-14000.,-10500.,vGeo.x);
      float flatUrban=smoothstep(.965,.993,n.y)*(1.-smoothstep(mix(120.,148.,inTamba),mix(185.,205.,inTamba),vWorld.y));
      float builtMask=(1.-green)*(1.-oliveForest*.88)*(1.-waterLike)*(1.-bareSoil*.78)*canopyClear
                     *smoothstep(.11,.24,luma)*(.20+.80*neutral)*flatUrban*airfieldMask;
      if(builtMask>.01){
        vec2 p=vGeo;
        float fp=groundFp;
        float dist=length(vWorld-cameraPosition);
        // Real street & urban rooftop structure extracted directly from the active orthophoto.
        vec2 orthoSig=orthophotoRoadContrast(baseLuma,luma,photoContrast);
        float photoTexture=smoothstep(.04,.30,orthoSig.x);
        float photoCorridor=orthoSig.y;
        float urban=builtMask*(.38+.62*max(photoTexture,photoCorridor));

        // 1. Continuous zero-dot organic street-corridor & urban-district night radiance.
        vec3 organicLamps=evalStreetLamps(p,geoDx,geoDy,urban,clamp(photoCorridor*.85+photoTexture*.35,0.,1.));

        // 2. Domain-warped organic arterial filaments (non-orthogonal, smoothly curved — zero waffle grid).
        const mat2 R_A=mat2(.883,-.469,.469,.883);
        const mat2 R_B=mat2(.616,.788,-.788,.616);
        vec2 roadWarp=vec2(vnoise(p*.0015+3.1),vnoise(p*.0015-5.7+11.3))-.5;
        vec2 wpA=R_A*(p+roadWarp*155.);
        vec2 wpB=R_B*(p-roadWarp*125.);
        float ridgeA=abs(vnoise(wpA*.0023+4.7)-.5);
        float ridgeB=abs(vnoise(wpB*.0034+17.2)-.5);
        float widthA=mix(.038,.075,smoothstep(8.,45.,fp));
        float widthB=mix(.042,.082,smoothstep(8.,45.,fp));
        float rA=ridgeA/widthA,rB=ridgeB/widthB;
        float filA=exp(-rA*rA);
        float filB=exp(-rB*rB);
        float organicRoad=clamp(max(filA,filB*.72),0.,1.)*smoothstep(.22,.66,vnoise(p*.00095+7.3));

        // 4. Regional urban & metropolitan hub warmth (strictly gated by orthophoto urban mask).
        float ujiHub=exp(-dot(p-vec2(3880.,12380.),p-vec2(3880.,12380.))/(3800.*3800.));
        float otsuHub=exp(-dot(p-vec2(10820.,180.),p-vec2(10820.,180.))/(4600.*4600.));
        float kusatsuHub=exp(-dot(p-vec2(17850.,-930.),p-vec2(17850.,-930.))/(5800.*5800.));
        float moriyamaHub=exp(-dot(p-vec2(21500.,-5370.),p-vec2(21500.,-5370.))/(4200.*4200.));
        float hirakataHub=exp(-dot(p-vec2(-10910.,19480.),p-vec2(-10910.,19480.))/(6500.*6500.));
        float naraHub=exp(-dot(p-vec2(5520.,35340.),p-vec2(5520.,35340.))/(5500.*5500.));
        float osakaMetro=exp(-dot(p-vec2(-23500.,36500.),p-vec2(-23500.,36500.))/(9500.*9500.));
        float kobeMetro=exp(-dot(p-vec2(-51800.,35000.),p-vec2(-51800.,35000.))/(5500.*5500.));
        float kameokaHub=exp(-dot(p-vec2(-16800.,-1200.),p-vec2(-16800.,-1200.))/(4200.*4200.));
        float yagiHub=exp(-dot(p-vec2(-21383.,-7378.),p-vec2(-21383.,-7378.))/(2800.*2800.));
        float sonobeHub=exp(-dot(p-vec2(-25400.,-11100.),p-vec2(-25400.,-11100.))/(4200.*4200.));
        float tambaHub=max(kameokaHub,max(yagiHub,sonobeHub));
        float regionalHub=max(max(ujiHub,otsuHub),max(max(kusatsuHub,moriyamaHub),max(hirakataHub,naraHub)));
        float metro=1.+.42*max(osakaMetro,kobeMetro)+.26*regionalHub+.45*tambaHub;

        // Warm-sodium, warm-white streetlamp & subtle cool-LED station/commercial palette
        // calibrated to Kyoto's terrain.ts warm amber night radiance.
        vec3 sodiumCol=vec3(1.,.65,.30);
        vec3 warmWhite=vec3(1.,.83,.58);
        vec3 col=mix(sodiumCol,warmWhite,clamp(photoCorridor*.50+organicRoad*.35,0.,1.));

        float townCluster=smoothstep(.26,.76,vnoise(p*.00062+2.1));
        float distGain=mix(.52,1.,smoothstep(600.,4200.,dist));
        float baseStrength=(.018+.022*townCluster)
                          +.052*photoCorridor
                          +.032*organicRoad*(.45+.55*photoTexture);
        float energy=(1.-exp(-baseStrength*urban*metro*2.4))/2.4;
        vec3 lampEmit=organicLamps*(.085*mix(.65,1.,distGain)*min(metro,1.5));
        emit=(col*energy+lampEmit)*nightGround*cityLightShimmer(vWorld);
      }
    }
    }
    gl_FragColor=vec4(fadeHorizon(applyValleyMistEmit(applyHaze(lit,emit,vWorld),emit,vWorld),vWorld),1.);
  }`;

export async function regionalGround(scene:THREE.Scene,env:Env,hf:Heightfield,aniso:number,legacy:Box[],onPhoto:(layers:RegionalPhotoLayers)=>void,prepare:(model:THREE.Object3D)=>Promise<unknown>,upload:(photo:THREE.Texture,needed:()=>boolean)=>Promise<void>,onShadowDirty?:()=>void,uploadMesh?:(model:THREE.Object3D,needed:()=>boolean)=>Promise<void>,onPatchMounted?:(box:Box)=>void) {
  const warmupProxy = createRegionalGroundWarmupMesh(env);
  warmupProxy.mesh.layers.enable(SHADOW_LAYER);
  const groundShaderReady = prepare(warmupProxy.mesh)
    .catch((err) => { console.warn('Regional ground shader warmup failed', err); })
    .finally(() => { warmupProxy.disposeGeometry(); });
  const [{grid,patches},surveys]=await Promise.all([loadJSON<GroundSurvey>('kansai/ground.json'),loadJSON<District[]>('kansai/districts/index.json')]);
  let boundaryMask: KansaiBoundaryMask | null = null;
  const [heights,boundary,cover,fine]=await Promise.all([
    loadGrid(grid),boundaryUniforms().then(async uniforms=>{
      // Extract CPU boundary mask before GPU upload closes the ImageBitmap backing store.
      boundaryMask = buildKansaiBoundaryMask(uniforms.coarse.value);
      // These integer lookups decide land ownership. Upload them intact before the first regional draw.
      for(const {value} of Object.values(uniforms)){
        await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
        await upload(value,()=>true);
        if(value.source?.dataReady)value.onUpdate?.(value);
      }
      return uniforms;
    }),loadBinary('kansai/canopy.bin').then(decodeTreeCover),
    Promise.all(surveys.flatMap(s=>s.grid?[s.grid]:[]).map(async grid=>new Grid(grid,await loadGrid(grid)))),
  ]);
  if (!boundaryMask) boundaryMask = await loadKansaiBoundaryMask();
  const coverBox = cover.box, coverW = cover.width, coverH = cover.height;
  const step=(coverBox[2]-coverBox[0])/coverW;
  const invCoverStep = 1 / step;
  // Pack native 40 m ESA WorldCover presence bitmask (1 = forested cell 1..15; 0 = open cropland/water 16 or bare/urban 0)
  // (~3.35 MB across 201x213 km) so regional forests stay crisp along narrow Shiga rice-field valleys & Lake Biwa shores
  // instead of bleeding 160 m across downsampled bilinear halos.
  const canopyPresentBits = new Uint8Array((coverW * coverH + 7) >>> 3);
  const canStride=Math.max(1,Math.ceil(Math.max(coverW,coverH)/1280));
  const canW=Math.ceil(coverW/canStride),canH=Math.ceil(coverH/canStride);
  const canBytes=new Uint8Array(canW*canH);
  let sliceStart = performance.now();
  for(let z=0;z<canH;z++){
    for(let x=0;x<canW;x++){
      let sum=0,nCells=0;
      for(let j=z*canStride;j<Math.min((z+1)*canStride,coverH);j++){
        const rowOff=j*coverW;
        for(let i=x*canStride;i<Math.min((x+1)*canStride,coverW);i++){
          const idx=rowOff+i;
          const v=cover.cells[idx];
          if(v>0 && v<16)canopyPresentBits[idx>>>3]|=1<<(idx&7);
          sum+=v===16?0:v*17;
          nCells++;
        }
      }
      canBytes[z*canW+x]=Math.round(sum/nCells);
    }
    const elapsed = performance.now() - sliceStart;
    if (!hasFrameBudget(elapsed)) {
      await yieldFrameWork(elapsed);
      sliceStart = performance.now();
    }
  }
  // Drop the 26.8 MB full-res canopy grid immediately; serve crisp regional forest queries from
  // the 40 m 1-bit presence mask (~3.35 MB) + coarse density grid (~1.6 MB).
  // Central Kyoto uses `woodland.bin` (`activeWoodlandRaster`), never `regional.canopy`.
  (cover as { cells: Uint8Array }).cells = new Uint8Array(0);
  const canInvStep = 1 / (step * canStride);
  function canopy(x:number,z:number){
    if(x<coverBox[0] || x>=coverBox[2] || z<coverBox[1] || z>=coverBox[3])return 0;
    const cx=Math.floor((x-coverBox[0])*invCoverStep);
    const cz=Math.floor((z-coverBox[1])*invCoverStep);
    if(cx<0 || cx>=coverW || cz<0 || cz>=coverH)return 0;
    const bitIdx=cz*coverW+cx;
    if((canopyPresentBits[bitIdx>>>3] & (1<<(bitIdx&7)))===0)return 0;
    const fx=THREE.MathUtils.clamp((x-coverBox[0])*canInvStep-0.5,0,canW-1);
    const fz=THREE.MathUtils.clamp((z-coverBox[1])*canInvStep-0.5,0,canH-1);
    const x0=Math.floor(fx),z0=Math.floor(fz);
    const x1=Math.min(x0+1,canW-1),z1=Math.min(z0+1,canH-1);
    const tx=fx-x0,tz=fz-z0;
    const row0=z0*canW,row1=z1*canW;
    const top=canBytes[row0+x0]*(1-tx)+canBytes[row0+x1]*tx;
    const bot=canBytes[row1+x0]*(1-tx)+canBytes[row1+x1]*tx;
    return Math.max(0.22, (top*(1-tz)+bot*tz)/255);
  }
  const canopyTex=new THREE.DataTexture(canBytes,canW,canH,THREE.RedFormat);
  canopyTex.generateMipmaps=true;
  canopyTex.minFilter=THREE.LinearMipmapLinearFilter;
  canopyTex.magFilter=THREE.LinearFilter;
  canopyTex.needsUpdate=true;
  await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
  await upload(canopyTex,()=>true);
  const uCanopy={value:canopyTex},uCanopyBox={value:new THREE.Vector4(...coverBox)},uCanopyOn={value:1};
  const ground:Ground=(x,z)=>{
    const kyoto=hf.bounds;
    const d=boxDistance(x,z,kyoto);
    if(d===0)return hf.height(x,z);
    const u=THREE.MathUtils.clamp((x-grid.box[0])/grid.step,0,grid.nx-1);
    const v=THREE.MathUtils.clamp((z-grid.box[1])/grid.step,0,grid.nz-1);
    const i=Math.min(Math.floor(u),grid.nx-2),j=Math.min(Math.floor(v),grid.nz-2),k=j*grid.nx+i;
    const low=THREE.MathUtils.lerp(heights[k],heights[k+1],u-i);
    const high=THREE.MathUtils.lerp(heights[k+grid.nx],heights[k+grid.nx+1],u-i);
    let h=THREE.MathUtils.lerp(low,high,v-j);
    for(const g of fine){
      const [w,n,e,s]=g.meta.box,edge=Math.min(x-w,e-x,z-n,s-z);
      if(edge>0)h=THREE.MathUtils.lerp(h,g.sample(x,z),THREE.MathUtils.smoothstep(edge,0,320));
    }
    h=applyYogoLakebed(x,z,h);
    if(d>=600)return h;
    const rim=hf.height(THREE.MathUtils.clamp(x,kyoto[0],kyoto[2]),THREE.MathUtils.clamp(z,kyoto[1],kyoto[3]));
    return THREE.MathUtils.lerp(rim,h,THREE.MathUtils.smoothstep(d,0,600));
  };

  const states=patches.map(p=>({patch:p,distance:Infinity,pending:false,pendingPromise:null as Promise<void>|null,retry:0,mesh:null as THREE.Mesh<THREE.BufferGeometry,THREE.ShaderMaterial>|null}));
  const uFarPhoto={value:null as THREE.Texture|null},uFarPhotoBox={value:new THREE.Vector4()},uFarPhotoMatch={value:0};
  const uWidePhoto={value:null as THREE.Texture|null},uWidePhotoBox={value:new THREE.Vector4()},uWidePhotoMatch={value:0};
  const uMidPhoto={value:null as THREE.Texture|null},uMidPhotoBox={value:new THREE.Vector4()},uMidPhotoMatch={value:0};
  const uClose={value:null as THREE.Texture|null},uCloseBox={value:new THREE.Vector4()},uCloseMatch={value:0};
  const uDistrict={value:null as THREE.Texture|null},uDistrictBox={value:new THREE.Vector4()};
  const uInset={value:null as THREE.Texture|null},uInsetBox={value:new THREE.Vector4()};
  const uKyotoBox={value:new THREE.Vector4(...hf.bounds)};
  // Keep uKyotoBox live-synced when deferred outer Kyoto DEM attaches after regionalGround initializes,
  // preventing a stale far.box seam right across Uji (z=14000) and Otsu (x=9000).
  const syncKyotoBox=()=>{
    const b=hf.bounds;
    if(uKyotoBox.value.x!==b[0]||uKyotoBox.value.y!==b[1]||uKyotoBox.value.z!==b[2]||uKyotoBox.value.w!==b[3]){
      uKyotoBox.value.set(b[0],b[1],b[2],b[3]);
    }
  };
  const uGroundFar=env.uGroundFar;
  let broad:RegionalPhoto|null=null,inset:RegionalPhoto|null=null,liveFar:RegionalPhoto|null=null,liveWide:RegionalPhoto|null=null,liveMid:RegionalPhoto|null=null,live:RegionalPhoto|null=null;
  const emitPhoto=()=>onPhoto({far:liveFar,wide:liveWide,mid:liveMid,close:live,district:broad,inset});
  // Keep old coverage visible and upload at most one full-resolution sheet per animation frame,
  // prioritizing live orthophotos and immediately-covering ground patches ahead of distant background patches.
  type UploadJob = { photo: THREE.Texture; needed: () => boolean; resolve: (ok: boolean) => void; reject: (err: unknown) => void };
  const highUploads: UploadJob[] = [];
  const normalUploads: UploadJob[] = [];
  let drainingUploads = false;
  function drainUploads() {
    if (drainingUploads) return;
    drainingUploads = true;
    void (async () => {
      try {
        while (highUploads.length || normalUploads.length) {
          const job = highUploads.shift() ?? normalUploads.shift()!;
          if (!job.needed()) { job.resolve(false); continue; }
          try {
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            if (!job.needed()) { job.resolve(false); continue; }
            await upload(job.photo, job.needed);
            const stillNeeded = job.needed();
            if (stillNeeded && job.photo.source?.dataReady) {
              job.photo.onUpdate?.(job.photo);
            }
            job.resolve(stillNeeded);
          } catch (err) {
            job.reject(err);
          }
        }
      } finally {
        drainingUploads = false;
        if (highUploads.length || normalUploads.length) drainUploads();
      }
    })();
  }
  function preparePhoto(photo:THREE.Texture,needed:()=>boolean,priority:'high'|'normal'='normal'){
    return new Promise<boolean>((resolve,reject)=>{
      const queue = priority === 'high' ? highUploads : normalUploads;
      queue.push({ photo, needed, resolve, reject });
      drainUploads();
    });
  }
  const districts=districtImagery(surveys,aniso,(photo,needed)=>preparePhoto(photo,needed,'normal'),(base,detail)=>{
    broad=base;inset=detail;
    uDistrict.value=base?.photo??null;uDistrictBox.value.fromArray(base?.box??[0,0,0,0]);
    uInset.value=detail?.photo??null;uInsetBox.value.fromArray(detail?.box??[0,0,0,0]);
    emitPhoto();
  });
  const photos=regionalPhoto(
    aniso,
    sheet=>{
      live=sheet;uClose.value=sheet?.photo??null;
      uCloseBox.value.fromArray(sheet?.box??[0,0,0,0]);
      uCloseMatch.value=sheet?.raw?1:0;
      emitPhoto();
    },
    sheet=>{
      liveMid=sheet;uMidPhoto.value=sheet?.photo??null;
      uMidPhotoBox.value.fromArray(sheet?.box??[0,0,0,0]);
      uMidPhotoMatch.value=sheet?.raw?1:0;
      emitPhoto();
    },
    async(photo,needed)=>{await preparePhoto(photo,needed,'high');},
    sheet=>{
      liveWide=sheet;uWidePhoto.value=sheet?.photo??null;
      uWidePhotoBox.value.fromArray(sheet?.box??[0,0,0,0]);
      uWidePhotoMatch.value=sheet?.raw?1:0;
      emitPhoto();
    },
    sheet=>{
      liveFar=sheet;uFarPhoto.value=sheet?.photo??null;
      uFarPhotoBox.value.fromArray(sheet?.box??[0,0,0,0]);
      uFarPhotoMatch.value=sheet?.raw?1:0;
      emitPhoto();
    },
  );
  const PATCH_SHADOW_DIST = 18000;
  const MOBILE_MAX_RESIDENT_PATCHES = 5;
  const fallbackBudget=regionalBudgetForTier(2);
  let activeTier:number=fallbackBudget.tier;
  let activeUnload=fallbackBudget.groundUnload;
  let mobileSafe=false;
  let maxResidentPatches=Infinity;
  const mountedBoxes: Box[] = [];
  const syncMountedBoxes = () => {
    mountedBoxes.length = 0;
    for (let i = 0; i < states.length; i++) {
      if (states[i].mesh) mountedBoxes.push(states[i].patch.box);
    }
  };
  const isPatchMounted = (x: number, z: number): boolean => {
    for (let i = 0; i < mountedBoxes.length; i++) {
      const b = mountedBoxes[i];
      if (x >= b[0] && x <= b[2] && z >= b[1] && z <= b[3]) return true;
    }
    return false;
  };
  const disposePatchState=(state:(typeof states)[number]):boolean=>{
    if(!state.mesh)return false;
    const hadShadow=state.mesh.layers.isEnabled(SHADOW_LAYER);
    scene.remove(state.mesh);
    state.mesh.geometry.dispose();
    state.mesh.material.uniforms.uPhoto.value.dispose();
    state.mesh.material.dispose();
    state.mesh=null;
    syncMountedBoxes();
    return hadShadow;
  };
  const enforcePatchCap=(limit:number=maxResidentPatches)=>{
    if(!Number.isFinite(limit))return;
    const mounted=states.filter(s=>s.mesh!==null);
    if(mounted.length<=limit)return;
    mounted.sort((a,b)=>b.distance-a.distance);
    let shadowTouched=false;
    let remaining=mounted.length;
    for(const state of mounted){
      if(remaining<=limit)break;
      if(limit>0 && state.distance===0)continue;
      if(disposePatchState(state))shadowTouched=true;
      remaining--;
    }
    if(shadowTouched)onShadowDirty?.();
  };
  const photoCacheForState=()=>mobileSafe?48:(activeTier<=1?80:180);
  const patchShouldCastShadow=(distance:number,tier:number)=>!mobileSafe && tier>=2 && distance<=PATCH_SHADOW_DIST;
  const applyQualityTier=(tier:number)=>{
    const normalized=Math.max(0,Math.min(4,Math.round(tier)));
    if(normalized===activeTier)return;
    activeTier=normalized;
    photos.setCacheLimit(photoCacheForState());
    let shadowTouched=false;
    for(const state of states){
      if(!state.mesh)continue;
      const wantShadow=patchShouldCastShadow(state.distance,activeTier);
      const hasShadow=state.mesh.layers.isEnabled(SHADOW_LAYER);
      if(wantShadow!==hasShadow){
        if(wantShadow)state.mesh.layers.enable(SHADOW_LAYER);
        else state.mesh.layers.disable(SHADOW_LAYER);
        shadowTouched=true;
      }
    }
    if(shadowTouched)onShadowDirty?.();
  };
  const setMobileSafeMode=(enabled:boolean)=>{
    mobileSafe=enabled;
    maxResidentPatches=enabled?MOBILE_MAX_RESIDENT_PATCHES:Infinity;
    photos.setCacheLimit(photoCacheForState());
    if(enabled){
      let shadowTouched=false;
      for(const state of states){
        if(state.mesh?.layers.isEnabled(SHADOW_LAYER)){
          state.mesh.layers.disable(SHADOW_LAYER);
          shadowTouched=true;
        }
      }
      if(shadowTouched)onShadowDirty?.();
      enforcePatchCap();
    }
  };
  const trimDistant=()=>{
    enforcePatchCap(mobileSafe?2:4);
    photos.setCacheLimit(mobileSafe?24:photoCacheForState());
  };
  photos.setCacheLimit(photoCacheForState());
  let running=0,last= -Infinity;
  function startPatchLoad(state:(typeof states)[number], keepPredicate?:()=>boolean, urgent=false):Promise<void>{
    if(state.mesh)return Promise.resolve();
    if(state.pending && state.pendingPromise)return state.pendingPromise;
    state.pending=true;
    running++;
    const keep = keepPredicate ?? (() => state.distance <= activeUnload);
    const job = loadTexture(state.patch.file,aniso).then(async photo=>{
      const uploadPriority = urgent || state.distance <= 4000 ? 'high' : 'normal';
      if(!await preparePhoto(photo,keep,uploadPriority)){photo.dispose();return;}
      const geometry=await patchGeometry(state.patch.box,hf.bounds,ground,fine,keep);
      if(!geometry){photo.dispose();return;}
      const material=new THREE.ShaderMaterial({uniforms:{...env,...boundary,uPhoto:{value:photo},uFarPhoto,uFarPhotoBox,uFarPhotoMatch,uWidePhoto,uWidePhotoBox,uWidePhotoMatch,uMidPhoto,uMidPhotoBox,uMidPhotoMatch,uClose,uCloseBox,uCloseMatch,uGroundFar,uDistrict,uDistrictBox,uInset,uInsetBox,uKyotoBox,uCanopy,uCanopyBox,uCanopyOn},vertexShader,fragmentShader,polygonOffset:true,polygonOffsetFactor:-1,polygonOffsetUnits:-2});
      material.customProgramCacheKey = () => 'regional-ground-v1';
      const mesh=new THREE.Mesh(geometry,material);
      const castsShadow=patchShouldCastShadow(state.distance,activeTier);
      if(castsShadow)mesh.layers.enable(SHADOW_LAYER);
      await groundShaderReady;
      await prepare(mesh);
      if(!keep()){mesh.geometry.dispose();material.dispose();photo.dispose();return;}
      if(uploadMesh)await uploadMesh(mesh,keep);
      if(!keep()){mesh.geometry.dispose();material.dispose();photo.dispose();return;}
      mesh.name='regional-ground';
      state.mesh=mesh;
      scene.add(mesh);
      freezeStaticObject(mesh);
      syncMountedBoxes();
      enforcePatchCap();
      if(castsShadow)onShadowDirty?.();
      onPatchMounted?.(state.patch.box);
    }).catch((err)=>{console.warn('Regional ground patch failed',state.patch.file,err);state.retry=Math.max(last, performance.now()/1000)+10;}).finally(()=>{state.pending=false;state.pendingPromise=null;running--;});
    state.pendingPromise = job;
    return job;
  }

  function update(x:number,z:number,y:number,now:number,destination?:{x:number;z:number},dirX=0,dirZ=0,budget:RegionalQualityBudget=fallbackBudget,dirY=-0.25,birdFlying=false,approach=false) {
    syncKyotoBox();
    applyQualityTier(budget.tier);
    const minInterval = birdFlying && !approach ? 0.35 : 0.15;
    if(now-last<minInterval)return;
    last=now;
    // Smoothly approach the adaptive spherical horizon radius so tier changes never pop.
    uGroundFar.value=THREE.MathUtils.lerp(uGroundFar.value,budget.groundFar,.25);
    activeUnload=budget.groundUnload;
    const altitude=Math.max(0,y-ground(x,z));
    const closeRadius:RegionalPhotoRadius=budget.photoRadius;
    const midRadius:RegionalPhotoRadius=closeRadius>=3?3:2;
    const wideRadius:RegionalPhotoRadius=(mobileSafe||activeTier<=1)?2:3;
    const farRadius:RegionalPhotoRadius=(mobileSafe||closeRadius===1)?2:3;
    const farMinAlt=(mobileSafe||activeTier<=1)?700:0;
    const closeMaxAlt=(mobileSafe||activeTier<=1)?700:0;
    const targets=computePhotoLayerTargets({
      x,z,altitude,dirX,dirZ,dirY,destination,birdFlying,
      closeRadius,midRadius,wideRadius,farRadius,
    });
    const coveredZoom=districts(targets.mid.x,targets.mid.z,now,2000);
    const insideLegacy=legacy.some(b=>boxDistance(targets.mid.x,targets.mid.z,b)===0);
    // At low/mid altitude inside central Kyoto keep live orthophotos quiet, but during high-altitude
    // overviews (> 1400 m) looking across Kyoto toward Uji/Otsu/Shiga keep wide/far backdrops active
    // while still suppressing mid/close sheets over the harmonized Kyoto core.
    const photosEnabled=!insideLegacy || altitude>1400;
    const effectiveCoveredZoom=insideLegacy ? Math.max(coveredZoom,15) : coveredZoom;
    photos(targets.close.x,targets.close.z,altitude,now,photosEnabled,{
      radius:closeRadius,
      wideRadius,
      farRadius,
      wideTilePx:(mobileSafe||closeRadius===1)?192:256,
      farTilePx:(mobileSafe||closeRadius===1)?224:256,
      farMinAlt,
      closeMaxAlt,
      idleDisposeSec:10,
      midTarget:targets.mid,
      wideTarget:targets.wide,
      farTarget:targets.far,
      maxZoom:budget.photoMaxZoom,
      z17MaxAlt:budget.photoZ17MaxAlt,
      coveredZoom:effectiveCoveredZoom,
      prefetch:!!destination,
      birdFlying,
      approach,
    });
    let shadowTouched=false;
    for(const state of states){
      state.distance=boxDistance(x,z,state.patch.box);
      if(state.mesh && state.distance>activeUnload){
        if(disposePatchState(state))shadowTouched=true;
      } else if(state.mesh){
        const wantShadow=patchShouldCastShadow(state.distance,activeTier);
        const hasShadow=state.mesh.layers.isEnabled(SHADOW_LAYER);
        if(wantShadow!==hasShadow){
          if(wantShadow)state.mesh.layers.enable(SHADOW_LAYER);
          else state.mesh.layers.disable(SHADOW_LAYER);
          shadowTouched=true;
        }
      }
    }
    if(shadowTouched)onShadowDirty?.();
    enforcePatchCap();
    const maxGroundConcurrency = birdFlying && !approach ? 1 : budget.groundConcurrency;
    const maxGroundLoad = birdFlying && !approach ? Math.min(budget.groundLoad, budget.groundFar + 8000) : budget.groundLoad;
    const hasDir = Math.hypot(dirX, dirZ) > 0.1;
    const aheadX = destination ? destination.x : (hasDir ? x + dirX * 14000 : x);
    const aheadZ = destination ? destination.z : (hasDir ? z + dirZ * 14000 : z);
    const patchPriority = (s: (typeof states)[number]) => {
      if (s.distance === 0) return -1e9;
      if (!hasDir && !destination) return s.distance;
      const aheadDist = boxDistance(aheadX, aheadZ, s.patch.box);
      return Math.min(s.distance, aheadDist * 0.72 + s.distance * 0.28);
    };
    const ordered = states.sort((a,b)=>patchPriority(a)-patchPriority(b));
    // Never let an under-camera patch wait behind distant background patches after a fast jump.
    const underCam = ordered[0];
    if(underCam && underCam.distance===0 && !underCam.mesh && !underCam.pending && underCam.retry<=now){
      void startPatchLoad(underCam, undefined, true);
    }
    let candidateIdx=0;
    for(const state of ordered){
      if(candidateIdx>=maxResidentPatches)break;
      if(running>=maxGroundConcurrency || state.distance>maxGroundLoad)break;
      candidateIdx++;
      if(state.mesh || state.pending || state.retry>now)continue;
      void startPatchLoad(state);
    }
  }

  /** Preload covering terrain patches and z15+z16 orthophotos around a destination (e.g. Itami approach) before jumping there. */
  async function preloadArea(
    x:number,
    z:number,
    y:number,
    budget:RegionalQualityBudget=fallbackBudget,
    opts?:{focusX?:number;focusZ?:number;radiusM?:number;maxPatches?:number;timeoutMs?:number;stillNeeded?:()=>boolean},
  ):Promise<void>{
    syncKyotoBox();
    applyQualityTier(budget.tier);
    const focusX = opts?.focusX ?? x;
    const focusZ = opts?.focusZ ?? z;
    const radiusM = opts?.radiusM ?? 18000;
    const requestedMaxPatches = Math.max(2, Math.min(6, opts?.maxPatches ?? 3));
    const maxPatches = mobileSafe ? Math.min(3, requestedMaxPatches) : requestedMaxPatches;
    const timeoutMs = opts?.timeoutMs ?? 8000;
    const stillNeeded = opts?.stillNeeded ?? (() => true);
    const now = performance.now() / 1000;
    activeUnload = Math.max(activeUnload, budget.groundUnload);
    uGroundFar.value = Math.max(uGroundFar.value, budget.groundFar);

    const targets = states
      .map(state => ({
        state,
        dist: Math.min(boxDistance(x, z, state.patch.box), boxDistance(focusX, focusZ, state.patch.box)),
      }))
      .filter(entry => entry.dist <= radiusM)
      .sort((a, b) => a.dist - b.dist)
      .slice(0, maxPatches);

    for (const { state, dist } of targets) {
      state.distance = Math.min(state.distance, dist);
    }

    const coveredZoom = districts(focusX, focusZ, now, 2000);
    const insideLegacy = legacy.some(b => boxDistance(focusX, focusZ, b) === 0);
    // Kick off orthophotos alongside the immediately covering ground patches so z13..z16 imagery uploads promptly.
    const closeRadius: RegionalPhotoRadius = budget.photoRadius;
    const wideRadius: RegionalPhotoRadius = (mobileSafe || activeTier <= 1) ? 2 : 3;
    const farMinAlt = (mobileSafe || activeTier <= 1) ? 700 : 0;
    const closeMaxAlt = (mobileSafe || activeTier <= 1) ? 700 : 0;
    const photoJob = !insideLegacy
      ? photos.preload(focusX, focusZ, Math.min(Math.max(40, y - ground(focusX, focusZ)), 180), now, {
          radius: closeRadius,
          wideRadius,
          farRadius: (mobileSafe || closeRadius === 1) ? 2 : 3,
          wideTilePx: (mobileSafe || closeRadius === 1) ? 192 : 256,
          farTilePx: (mobileSafe || closeRadius === 1) ? 224 : 256,
          farMinAlt,
          closeMaxAlt,
          idleDisposeSec: 10,
          maxZoom: budget.photoMaxZoom,
          z17MaxAlt: budget.photoZ17MaxAlt,
          coveredZoom,
          prefetch: true,
        })
      : Promise.resolve();
    // Build and mount the directly covering (dist === 0) patch first without frame-budget contention
    // from distant surrounding patches, then finish adjacent backdrop patches within the budget.
    const primaryTargets = targets.filter((t) => t.dist === 0);
    const secondaryTargets = targets.filter((t) => t.dist > 0);
    const deadlineAt = performance.now() + timeoutMs;
    const primaryJobs = primaryTargets.map(({ state }) =>
      startPatchLoad(state, () => stillNeeded() || state.distance <= activeUnload, true),
    );

    if (primaryJobs.length) {
      let pTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(primaryJobs),
          new Promise<void>((resolve) => { pTimer = setTimeout(resolve, Math.max(timeoutMs, 14000)); }),
        ]);
      } finally {
        if (pTimer !== undefined) clearTimeout(pTimer);
      }
    }
    if (!stillNeeded()) return;

    const secondaryJobs = secondaryTargets.map(({ state }) =>
      startPatchLoad(state, () => stillNeeded() || state.distance <= activeUnload, true),
    );
    const remainingMs = Math.max(1200, deadlineAt - performance.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...secondaryJobs, photoJob]),
        new Promise<void>(resolve => { timer = setTimeout(resolve, remainingMs); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  // Every patch that overlaps Kyoto's live terrain box south-west of BAY_HANDOFF is on screen.
  const bayHandoffReady=()=>{
    const k=hf.bounds;
    const handoff=states.filter(({patch:{box:b}})=>b[0]<BAY_HANDOFF.x && b[2]>k[0] && b[3]>BAY_HANDOFF.z && b[1]<k[3]);
    return handoff.length>0 && handoff.every(s=>s.mesh);
  };
  return {bounds:grid.box,ground,canopy,isPatchMounted,update,preloadArea,bayHandoffReady,setQualityTier:applyQualityTier,setMobileSafeMode,trimDistant,setPhotoCacheLimit:photos.setCacheLimit,imagery:{uDistrict,uDistrictBox,uInset,uInsetBox},boundaryMask};
}

/** Zero-network warmup proxy for the regional-ground terrain/sea shader on no-KHR devices. */
export function createRegionalGroundWarmupMesh(env:Env):{
  mesh:THREE.Mesh;
  material:THREE.Material;
  disposeGeometry:()=>void;
}{
  const dummy=new THREE.DataTexture(new Uint8Array([0,0,0,0]),1,1);
  dummy.needsUpdate=true;
  const zeroBox=new THREE.Vector4();
  const geo=new THREE.BufferGeometry();
  geo.setAttribute('position',new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0],3));
  geo.setAttribute('normal',new THREE.Float32BufferAttribute([0,1,0, 0,1,0, 0,1,0],3));
  geo.setAttribute('uv',new THREE.Float32BufferAttribute([0,0, 1,0, 0,1],2));
  geo.setAttribute('aCurvature',new THREE.Float32BufferAttribute([0,0,0],1));
  const material=new THREE.ShaderMaterial({
    uniforms:{
      ...env,
      coarse:{value:dummy},districts:{value:dummy},edges:{value:dummy},islets:{value:dummy},
      uPhoto:{value:dummy},uFarPhoto:{value:dummy},uFarPhotoBox:{value:zeroBox},uFarPhotoMatch:{value:0},
      uWidePhoto:{value:dummy},uWidePhotoBox:{value:zeroBox},uWidePhotoMatch:{value:0},
      uMidPhoto:{value:dummy},uMidPhotoBox:{value:zeroBox},uMidPhotoMatch:{value:0},
      uClose:{value:dummy},uCloseBox:{value:zeroBox},uCloseMatch:{value:0},
      uGroundFar:{value:50000},
      uDistrict:{value:dummy},uDistrictBox:{value:zeroBox},
      uInset:{value:dummy},uInsetBox:{value:zeroBox},
      uKyotoBox:{value:zeroBox},
      uCanopy:{value:dummy},uCanopyBox:{value:zeroBox},uCanopyOn:{value:0},
    },
    vertexShader,
    fragmentShader,
    polygonOffset:true,
    polygonOffsetFactor:-1,
    polygonOffsetUnits:-2,
  });
  material.customProgramCacheKey = () => 'regional-ground-v1';
  return {mesh:new THREE.Mesh(geo,material),material,disposeGeometry:()=>geo.dispose()};
}
