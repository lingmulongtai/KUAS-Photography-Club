import * as THREE from 'three';
import { CLOUD_SHADOW_GLSL, ENV_GLSL, type Env } from './env';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl';
import { WATER_WAKE_GLSL } from './water-wake.ts';
import type { Heightfield } from './heightfield';
import { LINE, type LineFeature } from './lines-data';
import { ROAD_GLSL } from './roads';
import {refineWaterSurfaceSteps} from './water-surface';
import {toLocal} from './geo';
import {computeRiverTidalWeights,createRiverTidalEvaluator} from './osaka-tidal';
import {loadBinary} from './data';
import {hasFrameBudget,yieldFrameWork} from './task-yield';
import type {KamoChannel} from './kamo-channel';
import {LAKE_YOGO_HOLES,LAKE_YOGO_OUTER,YOGO_WATER_LEVEL} from './yogo-shoreline';
import {releaseGeometryOnUpload} from './geometry-memory.ts';

const senkoji=toLocal(35.0157751,135.6655983);

/**
 * Rivers, the castle moat, Lake Biwa, Seta River and ponds from GSI water areas.
 * Surfaces mirror the sky, clouds, seasonal shoreline silhouettes, sun/moon glitter and
 * nighttime city reflections, with organic multi-octave waves and directional river flow.
 */
type WaterRoads = {
  uRoads: { value: THREE.Texture | null };
  uRoadBox: { value: THREE.Vector4 };
  uRoadsOn: { value: number };
  uRegionRoads:{value:THREE.Texture};
  uRegionRoadBox:{value:THREE.Vector4};
  uRegionRoadsOn:{value:number};
};

export function* waterSteps(env: Env, hf: Heightfield, lines: LineFeature[], roads: WaterRoads,
  regionalEdge=18,channel?:KamoChannel,regionalSurface=false) {
  const pos: number[] = [];
  const stable:number[]=[],profiles:number[]=[];
  let trianglesBuilt=0;
  for (let i = 0; i < lines.length; i++) {
    if(i && i%128===0)yield;
    const f = lines[i];
    if (f.kind !== LINE.water) continue;
    const ring = toVec(f.pts);
    const profile=waterProfile(ring,f.attr);
    const holes: THREE.Vector2[][] = [];
    while (i + 1 < lines.length && lines[i + 1].kind === LINE.waterHole) holes.push(toVec(lines[++i].pts));
    if (ring.length < 3) continue;
    let all: {x:number;y:number}[] = ring.concat(...holes);
    let tris: number[][];
    try {
      tris = THREE.ShapeUtils.triangulateShape(ring, holes);
    } catch {
      continue;
    }
    if(regionalSurface||f.attr===1||f.attr===2) {
      // A bounded fallback retains the complete shoreline if a pathological polygon is huge.
      let refined;
      for(const edge of [regionalEdge,regionalEdge*2,regionalEdge*4]) {
        try {refined=yield* refineWaterSurfaceSteps(all,tris,edge,40000,f.attr===1?{x:senkoji.x,y:senkoji.z}:undefined,regionalSurface&&edge<=36?(x,z)=>hf.height(x,z):undefined);break;} catch { /* retry coarser, never drop water */ }
      }
      if(refined) {all=refined.points;tris=refined.triangles;}
    }
    for (const t of tris) {
      if(++trianglesBuilt%512===0)yield;
      // face up
      const [a, b, c] = t.map((k) => all[k]);
      const up = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) < 0;
      for (const k of up ? t : [t[0], t[2], t[1]]) {
        const p = all[k];
        const ground=hf.height(p.x,p.y),fixed=channel&&channel.owns(f.pts);
        pos.push(p.x,fixed?channel.surface(p.x,p.y,ground):ground+.4,p.y);
        stable.push(fixed?channel.stability(p.x,p.y):0);
        profiles.push(...profile);
      }
    }
  }
  const position=new THREE.Float32BufferAttribute(pos,3);
  yield;
  const stability=new THREE.Float32BufferAttribute(stable,1);
  yield;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position',position);
  geo.setAttribute('aStable',stability);
  geo.setAttribute('aWater',new THREE.Float32BufferAttribute(profiles,3));
  releaseGeometryOnUpload(geo);
  const mesh = new THREE.Mesh(geo, waterMaterial(env,roads,regionalSurface?.35:30));
  mesh.frustumCulled = false;
  return mesh;
}

export interface WaterGeometryBuffers {
  pos: Float32Array;
  stable: Float32Array;
  profiles: Float32Array;
}

/** Pure geometry builder for water surfaces (worker-safe, zero DOM/WebGL). */
export function buildWaterBuffers(
  hf: Pick<Heightfield, 'height'>,
  lines: LineFeature[],
  regionalEdge = 18,
  channel?: Pick<KamoChannel, 'owns' | 'surface' | 'stability'>,
  regionalSurface = false,
): WaterGeometryBuffers {
  const pos: number[] = [];
  const stable: number[] = [];
  const profiles: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind !== LINE.water) continue;
    const ring = toVec(f.pts);
    const profile = waterProfile(ring, f.attr);
    const holes: THREE.Vector2[][] = [];
    while (i + 1 < lines.length && lines[i + 1].kind === LINE.waterHole) holes.push(toVec(lines[++i].pts));
    if (ring.length < 3) continue;
    let all: { x: number; y: number }[] = ring.concat(...holes);
    let tris: number[][];
    try {
      tris = THREE.ShapeUtils.triangulateShape(ring, holes);
    } catch {
      continue;
    }
    if (regionalSurface || f.attr === 1 || f.attr === 2) {
      let refined;
      for (const edge of [regionalEdge, regionalEdge * 2, regionalEdge * 4]) {
        try {
          const gen = refineWaterSurfaceSteps(
            all,
            tris,
            edge,
            40000,
            f.attr === 1 ? { x: senkoji.x, y: senkoji.z } : undefined,
            regionalSurface && edge <= 36 ? (x, z) => hf.height(x, z) : undefined,
          );
          for (;;) {
            const s = gen.next();
            if (s.done) { refined = s.value; break; }
          }
          break;
        } catch { /* retry coarser */ }
      }
      if (refined) { all = refined.points; tris = refined.triangles; }
    }
    for (const t of tris) {
      const [a, b, c] = t.map((k) => all[k]);
      const up = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) < 0;
      for (const k of up ? t : [t[0], t[2], t[1]]) {
        const p = all[k];
        const ground = hf.height(p.x, p.y);
        const fixed = channel && channel.owns(f.pts);
        pos.push(p.x, fixed ? channel.surface(p.x, p.y, ground) : ground + 0.4, p.y);
        stable.push(fixed ? channel.stability(p.x, p.y) : 0);
        profiles.push(...profile);
      }
    }
  }
  return {
    pos: new Float32Array(pos),
    stable: new Float32Array(stable),
    profiles: new Float32Array(profiles),
  };
}

/** Wrap prebuilt/worker water buffers into a Three.js mesh in <1 ms on the main thread. */
export function meshFromWaterBuffers(
  env: Env,
  roads: WaterRoads,
  buffers: WaterGeometryBuffers,
  regionalSurface = false,
): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(buffers.pos, 3));
  geo.setAttribute('aStable', new THREE.BufferAttribute(buffers.stable, 1));
  geo.setAttribute('aWater', new THREE.BufferAttribute(buffers.profiles, 3));
  releaseGeometryOnUpload(geo);
  const mesh = new THREE.Mesh(geo, waterMaterial(env, roads, regionalSurface ? 0.35 : 30));
  mesh.frustumCulled = false;
  return mesh;
}

// The river's main axis follows the length-weighted orientation of its banks.
export function waterProfile(ring:readonly {x:number;y:number}[],attr:number):[number,number,number]{
  let xx=0,xy=0,yy=0,perimeter=0,area=0;
  for(let i=0,j=ring.length-1;i<ring.length;j=i++){
    const a=ring[j],b=ring[i],x=b.x-a.x,y=b.y-a.y,length=Math.hypot(x,y);
    if(length===0)continue;
    perimeter+=length;area+=a.x*b.y-b.x*a.y;
    xx+=x*x/length;xy+=x*y/length;yy+=y*y/length;
  }
  const angle=.5*Math.atan2(2*xy,xx-yy);
  const compactness=2*Math.PI*Math.abs(area)/Math.max(1,perimeter*perimeter);
  const river=attr===1 || attr===2 || compactness<.32;
  return [river?1:0,Math.cos(angle),Math.sin(angle)];
}

export function waterMaterial(
  env:Env,
  roads:WaterRoads,
  bias:number,
  surfaceClearance=false,
  options?:{roadCut?:boolean;horizonFade?:boolean;tidalSea?:boolean},
){
  const roadCut = options?.roadCut !== false;
  const tidalSea = options?.tidalSea === true;
  const defines: Record<string, number> = {};
  if (roadCut) defines.WATER_ROAD_CUT = 1;
  if (tidalSea) defines.WATER_TIDAL_SEA = 1;
  const material = new THREE.ShaderMaterial({
    defines,
    uniforms: {
      ...env,
      ...roads,
      uWaterBias:{value:bias},
      uClearance:{value:surfaceClearance?1:0},
      uGroundFar:env.uGroundFar ?? {value:92000},
      uHorizonFade:{value:options?.horizonFade?1:0},
      uRoadCut:{value:roadCut?1:0},
    },
    vertexShader: /* glsl */ `
      attribute float aStable;
      attribute vec3 aWater;
      attribute float aTidal;
      uniform float uWaterBias;
      uniform float uClearance;
      varying float vStable;
      varying vec3 vWater;
      varying vec3 vWorld;
      varying vec2 vGeo;
      varying float vTidal;
      void main(){
        vGeo = position.xz;
        vec4 wp = modelMatrix * vec4(position, 1.);
        vec3 p = wp.xyz;
        vWorld = p;
        vStable=aStable;vWater=aWater;vTidal=aTidal;
        vec3 toCam = cameraPosition - p;
        float dist = length(toCam);
        float pull;
        if (uClearance > .5) {
          // Keep Lake Biwa's shoreline, Seta River and Osaka rivers cleanly above coarse 100-200 m
          // terrain slopes at every range (so lakes & rivers never shrink or dry up close), while staying below bridges.
          float nearPull = aWater.x > 1.5
            ? clamp(dist * .0065, 1.25, 11.)
            : clamp(dist * .0045, .85, 7.5);
          float farLake = aWater.x > 1.5 ? smoothstep(2600., 14000., dist) : 0.;
          pull = mix(nearPull, max(nearPull, min(dist * .0038, 110.)), farLake);
        } else {
          float farLake = aWater.x > 1.5 ? smoothstep(2500., 14000., dist) : 0.;
          pull = mix(min(dist * .004, uWaterBias), max(uWaterBias, min(dist * .0035, 110.)), farLake);
        }
        p += toCam / max(dist,.01) * pull * (1.-aStable);
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${CLOUD_SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${WATER_WAKE_GLSL}
      #ifdef WATER_ROAD_CUT
      ${ROAD_GLSL}
      uniform float uRoadCut;
      #endif
      varying vec3 vWorld;
      varying vec2 vGeo;
      varying float vStable;
      varying vec3 vWater;
      varying float vTidal;
      uniform float uWaterSunVis;
      uniform vec2 uWaterSunOrigin;
      uniform sampler2D uPlanarTex;
      uniform float uPlanarMix;
      uniform float uPlanarPlaneY;
      uniform float uPlanarTol;
      uniform mat4 uPlanarVP;
      uniform float uGroundFar;
      uniform float uHorizonFade;

      vec3 fadeHorizon(vec3 color, vec3 world) {
        vec3 delta = world - cameraPosition;
        float radialDist = length(delta);
        float fade = smoothstep(uGroundFar * .84, uGroundFar, radialDist);
        return fade > 0. ? mix(color, skyBackground(delta / max(radialDist, 1e-4)), fade) : color;
      }

      vec3 blendPlanarReflection(vec3 fallbackRefl, vec2 slope, float distToCam, bool calm, float planeY) {
        if (uPlanarMix <= .001) return fallbackRefl;
        vec4 reflClip = uPlanarVP * vec4(vWorld.x, uPlanarPlaneY, vWorld.z, 1.);
        if (reflClip.w <= .01) return fallbackRefl;
        vec2 baseUv = (reflClip.xy / max(reflClip.w, .0001)) * .5 + .5;
        vec2 reflUv = baseUv + slope * (calm ? .14 : .22);
        vec2 uv = clamp(reflUv, vec2(.004), vec2(.996));
        vec3 refl = textureLod(uPlanarTex, uv, 0.).rgb;
        bool ok = refl.r < 1e20 && refl.g < 1e20 && refl.b < 1e20 && refl.r > -1e20 && refl.g > -1e20 && refl.b > -1e20;
        if (!ok || any(isnan(refl))) return fallbackRefl;
        refl = clamp(refl, 0., 2000.);
        vec2 edge = min(baseUv, 1. - baseUv);
        float edgeFade = smoothstep(0., .06, min(edge.x, edge.y));
        float planeFade = 1. - smoothstep(uPlanarTol * .3, uPlanarTol, abs(planeY - uPlanarPlaneY));
        float distFade = 1. - smoothstep(6000., 18000., distToCam);
        float mixAmt = clamp(uPlanarMix * edgeFade * planeFade * distFade, 0., .96);
        return mix(fallbackRefl, refl, mixAmt);
      }

      // Multi-octave rotated organic wave gradient (analytical derivatives avoid 3x finite-difference shader bloat).
      vec2 waveGrad(vec2 p, vec2 drift, float fine, float med, float broad){
        const mat2 R1 = mat2(.80, -.60, .60, .80);
        const mat2 R2 = mat2(.54, .84, -.84, .54);
        const mat2 R3 = mat2(-.38, .92, -.92, -.38);
        vec2 warp = vec2(vnoise(p * .035 + drift * .25), vnoise(p * .035 - drift * .21 + 17.3)) - .5;
        vec2 q0 = p + warp * 5.5;
        vec2 g = vec2(0.);
        if (broad > .001) {
          g += (vnoiseD(R1 * (q0 * .055) + drift * .38).yz * R1) * (.055 * 1.15 * broad);
          g += (vnoiseD(R2 * (q0 * .115) - drift * .52 + 11.4).yz * R2) * (.115 * .68 * broad);
        }
        if (med > .001) {
          g += (vnoiseD(R3 * (q0 * .24) + drift * .85 + 29.7).yz * R3) * (.24 * .42 * med);
        }
        if (fine > .001) {
          g += (vnoiseD(R1 * (p * .58) - drift * 1.35 + 47.1).yz * R1) * (.58 * .22 * fine);
        }
        return g;
      }

      // Environment reflection: live sky dome & volumetric cloud deck, seasonal mountain/shoreline
      // silhouette near the horizon, and warm nighttime bank/city light reflections.
      vec3 reflectScenery(vec3 r, vec3 wp, bool lake, bool river, float csh){
        vec3 sky = reflectSkyAndClouds(r, wp, lake ? .22 : (river ? .26 : .12));
        // Low-angle surrounding hills / shoreline / city silhouette mirrored on the water.
        float az = atan(r.x, r.z);
        float ridge = .055 + .048 * vnoise(vec2(az * 3.1 + wp.x * .00004, wp.z * .00004 + 4.2))
                           + .026 * vnoise(vec2(az * 7.8 + 12.1, wp.x * .00007 - wp.z * .00007));
        float ridgeScale = lake ? .85 : (river ? 1.25 : 1.55);
        float sill = 1. - smoothstep(ridge * ridgeScale * .65, ridge * ridgeScale * 1.15 + .018, r.y);
        vec3 hillBase = vec3(.08, .12, .08);
        hillBase = mix(hillBase, vec3(.16, .10, .06), uAutumn * .65);
        hillBase = mix(hillBase, vec3(.07, .14, .07), uSummer * .55);
        hillBase = mix(hillBase, vec3(.14, .12, .13), uSpring * .4);
        hillBase = mix(hillBase, vec3(.22, .24, .27), uSnow * .65);
        vec3 cityTone = vec3(.11, .12, .13);
        float urbanMix = river ? .55 : (lake ? .32 : .42);
        vec3 landCol = mix(hillBase, cityTone, urbanMix) * (skyLight(vec3(0., .7, .7)) + uSunLight * max(uSunDir.y, 0.) * .55 * csh);
        // Subtle warm city / shoreline glow reflected across water at night.
        if (uCity > .01) {
          float shoreBand = exp(-r.y * 18.) * (.45 + .55 * vnoise(vec2(az * 14. + wp.x * .0004, wp.z * .0004)));
          landCol += vec3(1., .64, .32) * shoreBand * uCity * (river ? .42 : (lake ? .22 : .28));
        }
        float reflStrength = lake ? .58 : (river ? .68 : .76);
        return mix(sky, landCol, sill * reflStrength);
      }

      #ifdef WATER_TIDAL_SEA
      vec2 stokesWave(vec2 p, vec2 dir, float k, float spd, float amp){
        float ph = dot(p, dir) * k - uTime * spd;
        return dir * ((-sin(ph) - .34 * sin(2. * ph)) * amp);
      }
      // Open-sea surface. Matches regional-ground.ts renderSea() so Osaka Bay harbours,
      // the open sea and the tidal river reaches join with no visible seam.
      vec3 seaSurface(vec2 q, float footprint, float planeY, vec3 wake){
        const mat2 R0 = mat2(.90, -.435, .435, .90);
        const mat2 R1 = mat2(.80, -.60, .60, .80);
        const mat2 R2 = mat2(.54, .84, -.84, .54);
        const mat2 R3 = mat2(-.38, .925, -.925, -.38);
        float macro = 1. - smoothstep(8., 62., footprint);
        float broad = 1. - smoothstep(3.5, 32., footprint);
        float med = 1. - smoothstep(.7, 13., footprint);
        float fine = 1. - smoothstep(.12, 3.2, footprint);
        vec2 drift = vec2(uTime * .42, uTime * .30);
        vec2 wp0 = vec2(vnoise(q * .016 + drift * .10), vnoise(q * .016 - drift * .08 + 13.7)) - .5;
        vec2 q0 = q + wp0 * 10.5;
        vec2 g = vec2(0.);
        if (macro > .001) {
          g += stokesWave(q0, vec2(.84, -.54), .116, .95, .064 * macro);
          g += stokesWave(q0, vec2(.56, -.83), .202, 1.18, .058 * macro);
          vec2 m0 = vnoiseD(R0 * (q0 * .022) * vec2(1., 2.4) + drift * .20).yz;
          g += ((m0 * vec2(1., 2.4)) * R0) * (.058 * macro);
        }
        if (broad > .001) {
          g += stokesWave(q0, vec2(.74, -.67), .392, 1.52, .076 * broad);
          g += stokesWave(q0, vec2(.95, -.31), .680, 1.88, .064 * broad);
          vec2 b1 = vnoiseD(R1 * (q0 * .058) * vec2(1., 2.3) + drift * .38).yz;
          g += ((b1 * vec2(1., 2.3)) * R1) * (.072 * broad);
          vec2 b2 = vnoiseD(R2 * (q0 * .125) * vec2(1., 1.8) - drift * .48 + 9.4).yz;
          g += ((b2 * vec2(1., 1.8)) * R2) * (.060 * broad);
        }
        if (med > .001) {
          g += stokesWave(q0, vec2(.42, -.91), 1.28, 2.35, .054 * med);
          g += (vnoiseD(R3 * (q0 * .29) + drift * .84 + 24.1).yz * R3) * (.074 * med);
        }
        if (fine > .001) {
          g += (vnoiseD(R1 * (q * .72) - drift * 1.35 + 47.1).yz * R1) * (.058 * fine);
        }
        const mat2 RW = mat2(.86, -.51, .51, .86);
        vec2 wq = RW * q;
        float wWarp = (vnoise(wq * .00034 + vec2(uTime * .005, -uTime * .004)) - .5) * 460.;
        float windLane = vnoise((wq + vec2(0., wWarp)) * vec2(.00044, .00160) + vec2(uTime * .010, -uTime * .006));
        float windDetail = vnoise(wq * vec2(.0014, .0042) - vec2(uTime * .014, uTime * .009) + 5.3);
        float windSlick = smoothstep(.26, .76, windLane * .66 + windDetail * .34);
        float gust = mix(1.38, .36, windSlick);
        vec2 slope = g * gust + wake.yz;
        vec3 n = normalize(vec3(slope.x, 1., slope.y));
        vec3 view = normalize(vWorld - cameraPosition);
        vec3 r = reflect(view, n);
        r.y = clamp(abs(r.y) + .016, .008, 1.);
        vec3 rn = normalize(r);
        float facing = clamp(dot(-view, n), 0., 1.);
        float fres = .028 + mix(.86, .97, windSlick) * pow(1. - facing, 4.2);
        vec3 sky = reflectSkyAndClouds(rn, vWorld, clamp((1. - windSlick) * .32 + (1. - med) * .22, 0., 1.));
        float csh = mix(.48, 1., cloudShadow(vWorld));
        float localOcc = 1. - smoothstep(4500., 14000., length(q - uWaterSunOrigin));
        float sunVis = mix(1., clamp(uWaterSunVis, 0., 1.), localOcc);
        float directVis = csh * sunVis;
        float sunSpark = directVis * (1. + .36 * smoothstep(.64, .96, directVis) * uSunbreak);
        float az = atan(rn.x, rn.z);
        float ridge = .038 + .032 * vnoise(vec2(az * 3.2 + q.x * .00003, q.y * .00003 + 3.7));
        float sill = 1. - smoothstep(ridge * .6, ridge * 1.15 + .015, rn.y);
        vec3 shoreCol = vec3(.062, .075, .088) * (skyLight(vec3(0., .7, .7)) + uSunLight * max(uSunDir.y, 0.) * .5 * directVis);
        if (uCity > .01) {
          float glow = exp(-rn.y * 16.) * (.45 + .55 * vnoise(vec2(az * 12. + q.x * .0003, q.y * .0003)));
          shoreCol += vec3(1., .64, .32) * glow * uCity * .24;
        }
        float distToCam = length(vWorld - cameraPosition);
        vec3 envRefl = mix(sky, shoreCol, sill * .38);
        envRefl = blendPlanarReflection(envRefl, slope, distToCam, false, planeY);
        vec3 ambient = skyLight(vec3(0., 1., 0.)) + uSunLight * max(uSunDir.y, 0.) * (directVis + .16 * sunSpark);
        float seaUnresolved = clamp((1. - fine) * .18 + (1. - med) * .32 + (1. - broad) * .32 + (1. - macro) * .18, 0., 1.);
        float seaFres = fres * mix(1., .86, seaUnresolved * (1. - windSlick * .58));
        float facetLit = clamp(dot(n, uSunDir), 0., 1.);
        float waveRelief = .62 + .64 * facetLit + .24 * clamp(slope.x * 1.8 + slope.y * 1.8, -.45, .55);
        float reflLuma = dot(envRefl, vec3(.2126, .7152, .0722));
        vec3 seaRefl = mix(envRefl, vec3(reflLuma) * vec3(.93, .98, 1.04), .22 * (1. - uCity));
        vec3 col = mix(vec3(.008, .024, .030) * ambient * waveRelief, seaRefl, seaFres);
        // Subtle wave-crest emerald/turquoise forward sun translucency when looking toward the sun
        float seaSss = pow(max(dot(view, uSunDir), 0.), 4.) * (1. - facing) * smoothstep(.02, .35, uSunDir.y) * directVis * (1. - seaUnresolved * .55);
        col += vec3(.018, .105, .102) * uSunLight * seaSss * .42;
        float sunDot = max(dot(rn, uSunDir), 0.);
        float moonDot = max(dot(rn, uMoonDir), 0.);
        float seaTight = mix(170., 56., seaUnresolved);
        float seaBroad = mix(24., 16., seaUnresolved);
        float seaTightGain = mix(1., .42, seaUnresolved);
        float seaBroadGain = mix(1., 1.2, seaUnresolved);
        float lowSun = (1. - smoothstep(.03, .34, uSunDir.y)) * smoothstep(-.03, .015, uSunDir.y);
        // Bruneton-inspired subpixel slope-variance anisotropic solar & lunar glitter path
        vec3 hSunRaw = uSunDir - view;
        float hSunLen = length(hSunRaw);
        vec3 hSun = hSunLen > 1e-4 ? (hSunRaw / hSunLen) : vec3(0.);
        vec2 dSlopeS = hSun.xz / max(hSun.y, .06) - slope;
        float sigma2S = mix(.0018, .0115, seaUnresolved) * (.62 + .56 * gust);
        float sunGlitMask = smoothstep(-.02, .03, uSunDir.y) * smoothstep(.04, .14, hSun.y);
        float brunetonSun = sunGlitMask * exp(-.5 * dot(dSlopeS, dSlopeS) / max(sigma2S, 1e-4)) * min(1.55, .0024 / max(sigma2S, 1e-4));
        float glitterPath = brunetonSun * (.92 + 1.18 * lowSun);
        col += uSunLight * sunSpark * (pow(sunDot, seaTight) * (.34 * seaTightGain) + pow(sunDot, seaBroad) * (.095 * seaBroadGain) + glitterPath);
        vec3 hMoonRaw = uMoonDir - view;
        float hMoonLen = length(hMoonRaw);
        vec3 hMoon = hMoonLen > 1e-4 ? (hMoonRaw / hMoonLen) : vec3(0.);
        vec2 dSlopeM = hMoon.xz / max(hMoon.y, .06) - slope;
        float moonGlitMask = smoothstep(-.02, .03, uMoonDir.y) * smoothstep(.04, .14, hMoon.y);
        float brunetonMoon = moonGlitMask * exp(-.5 * dot(dSlopeM, dSlopeM) / max(sigma2S, 1e-4)) * min(1.55, .0024 / max(sigma2S, 1e-4));
        col += uMoonLight * (pow(moonDot, seaTight) * (.95 * seaTightGain) + pow(moonDot, seaBroad) * (.28 * seaBroadGain) + brunetonMoon * 2.15);
        if (wake.x > .005) {
          vec3 wakeLit = vec3(.86, .91, .95) * (ambient + uMoonLight * .65);
          col = mix(col, wakeLit, wake.x * .86);
        }
        return col;
      }
      #endif

      void main(){
        vec2 q = vWorld.xz;
        float footprint=max(length(dFdx(q)),length(dFdy(q)));
        #ifdef WATER_ROAD_CUT
        Road road = roadAt(vGeo);
        if (uRoadCut > .5 && road.edge <= 0. && vStable < .001) discard;
        #endif
        #ifdef WATER_TIDAL_SEA
        bool baySea = vWater.x > 2.5;
        float planeY = baySea ? 0. : mix(vWorld.y, 0., vTidal);
        #else
        const bool baySea = false;
        float planeY = vWorld.y;
        #endif
        bool lake = vWater.x > 1.5 && !baySea;
        bool river = vWater.x > .5 && !lake && !baySea;
        // Single evalWaterWake call site avoids FXC duplicating the wake loop across river/lake and sea branches.
        vec3 wake = evalWaterWake(q, uTime);
        vec3 col = vec3(0.);
        if (!baySea) {
          vec2 axis=normalize(vWater.yz),crosswind=vec2(-axis.y,axis.x);
          vec2 along=vec2(dot(q,axis),dot(q,crosswind));

          float broad = 1. - smoothstep(1.2, 9.5, footprint);
          float med   = 1. - smoothstep(.35, 3.2, footprint);
          float fine  = 1. - smoothstep(.08, .95, footprint);

          vec2 sampleCoord;
          vec2 drift;
          if (river) {
            // Elongate wave shapes along the river channel and advect steadily downstream.
            sampleCoord = vec2(along.x * .58, along.y * 1.45);
            drift = vec2(-uTime * 1.55, sin(uTime * .23) * .12);
          } else if (lake) {
            sampleCoord = q * .85;
            drift = vec2(uTime * .46, uTime * .31);
          } else {
            // Ponds & castle moats: calm, gentle ripples.
            sampleCoord = q * 1.15;
            drift = vec2(uTime * .14, -uTime * .10);
          }

          vec2 localGrad = waveGrad(sampleCoord, drift, fine, med, broad);

          // Wind gusts create natural calm vs ruffled patches across Lake Biwa.
          float gust = lake ? (.55 + .70 * vnoise(q * .0016 + vec2(uTime * .018, -uTime * .012))) : 1.;
          float ripple = (lake ? .115 : river ? .095 : .032) * gust;
          vec2 slope = river
            ? (axis * (localGrad.x * .58) + crosswind * (localGrad.y * 1.45)) * ripple
            : localGrad * ripple;
          slope += wake.yz;
          vec3 n = normalize(vec3(slope.x, 1., slope.y));

          vec3 view = normalize(vWorld - cameraPosition);
          vec3 r = reflect(view, n);
          r.y = clamp(abs(r.y) + (lake ? .025 : river ? .04 : .012), .012, 1.);
          vec3 rn = normalize(r);

          float csh = cloudShadow(vWorld);
          float localOcc = 1. - smoothstep(4500., 14000., length(q - uWaterSunOrigin));
          float sunVis = mix(1., clamp(uWaterSunVis, 0., 1.), localOcc);
          float directVis = csh * sunVis;
          float sunSpark = directVis * (1. + .32 * smoothstep(.64, .96, directVis) * uSunbreak);
          float distToCam = length(vWorld - cameraPosition);
          float unresolved = clamp((1. - fine) * .30 + (1. - med) * .38 + (1. - broad) * .32, 0., 1.);
          float facing = clamp(dot(-view, n), 0., 1.);
          float fres = (.04 + .90 * pow(1. - facing, 4.6)) * mix(1., .86, unresolved);
          vec3 deep = lake ? vec3(.008, .036, .058) : river ? vec3(.014, .044, .042) : vec3(.016, .032, .024);
          vec3 ambient = skyLight(vec3(0., 1., 0.)) + uSunLight * max(uSunDir.y, 0.) * (directVis + .16 * sunSpark);
          vec3 envRefl = reflectScenery(rn, vWorld, lake, river, directVis);
          envRefl = blendPlanarReflection(envRefl, slope, distToCam, !lake && !river, planeY);
          col = mix(deep * ambient, envRefl, fres);
          // Subtle wave-crest emerald/turquoise forward sun translucency on open lakes & rivers
          float waterSss = pow(max(dot(view, uSunDir), 0.), 4.) * (1. - facing) * smoothstep(.02, .35, uSunDir.y) * directVis * (1. - unresolved * .55) * (lake ? 1. : river ? .55 : .25);
          col += vec3(.018, .105, .096) * uSunLight * waterSss * .38;

          // Bruneton-inspired subpixel slope-variance solar & lunar glitter path + broad grazing sheen
          float sunDot = max(dot(rn, uSunDir), 0.);
          float moonDot = max(dot(rn, uMoonDir), 0.);
          float baseTight = lake ? 180. : river ? 120. : 240.;
          float baseBroad = lake ? 26. : river ? 20. : 38.;
          float tight = mix(baseTight, baseTight * .28, unresolved);
          float broadGloss = mix(baseBroad, baseBroad * .65, unresolved);
          float tightGain = mix(1., .38, unresolved);
          float broadGain = mix(1., 1.25, unresolved);
          float lowSun = (1. - smoothstep(.03, .34, uSunDir.y)) * smoothstep(-.03, .015, uSunDir.y);
          vec3 hSunRaw = uSunDir - view;
          float hSunLen = length(hSunRaw);
          vec3 hSun = hSunLen > 1e-4 ? (hSunRaw / hSunLen) : vec3(0.);
          vec2 dSlopeS = hSun.xz / max(hSun.y, .06) - slope;
          float baseSigma = lake ? .0016 : river ? .0022 : .0010;
          float sigma2S = mix(baseSigma, baseSigma * 5.8, unresolved) * (.64 + .52 * gust);
          float sunGlitMask = smoothstep(-.02, .03, uSunDir.y) * smoothstep(.04, .14, hSun.y);
          float brunetonSun = sunGlitMask * exp(-.5 * dot(dSlopeS, dSlopeS) / max(sigma2S, 1e-4)) * min(1.55, .0023 / max(sigma2S, 1e-4));
          float glitterPath = brunetonSun * (.92 + 1.18 * lowSun);
          col += uSunLight * sunSpark * (pow(sunDot, tight) * (.34 * tightGain) + pow(sunDot, broadGloss) * (.095 * broadGain) + glitterPath);
          vec3 hMoonRaw = uMoonDir - view;
          float hMoonLen = length(hMoonRaw);
          vec3 hMoon = hMoonLen > 1e-4 ? (hMoonRaw / hMoonLen) : vec3(0.);
          vec2 dSlopeM = hMoon.xz / max(hMoon.y, .06) - slope;
          float moonGlitMask = smoothstep(-.02, .03, uMoonDir.y) * smoothstep(.04, .14, hMoon.y);
          float brunetonMoon = moonGlitMask * exp(-.5 * dot(dSlopeM, dSlopeM) / max(sigma2S, 1e-4)) * min(1.55, .0023 / max(sigma2S, 1e-4));
          col += uMoonLight * (pow(moonDot, tight) * (.95 * tightGain) + pow(moonDot, broadGloss) * (.28 * broadGain) + brunetonMoon * 2.15);
          if (wake.x > .005) {
            vec3 wakeLit = vec3(.86, .91, .95) * (skyLight(vec3(0., 1., 0.)) + uSunLight * max(uSunDir.y, 0.) * directVis + uMoonLight * .65);
            col = mix(col, wakeLit, wake.x * .86);
          }
          // Spring Hanaikada (花筏): drifting pearl-pink cherry petal ribbons along Kamo River & canals (0 draw calls)
          if (uSpring > .14 && !lake && distToCam < 380.) {
            float hanaNyquist = 1. - smoothstep(.35, 1.6, footprint);
            float hanaFade = smoothstep(.14, .70, uSpring)
              * (1. - smoothstep(140., 360., distToCam))
              * (1. - smoothstep(.20, .65, uSnow))
              * (1. - vTidal)
              * hanaNyquist;
            if (hanaFade > .01) {
              // Use rebase-invariant vGeo projected along the river channel (near-still eddies on ponds/moats)
              vec2 geoAlong = river ? vec2(dot(vGeo, axis), dot(vGeo, crosswind)) : vGeo;
              float flowSpeed = river ? .28 : .03;
              float tWrap = mod(uTime, 6283.1853);
              vec2 flowP = geoAlong * .28 + vec2(-tWrap * flowSpeed, sin(geoAlong.x * .055 + tWrap * .12) * .65);
              float ribbon = smoothstep(.48, .78, vnoise(flowP * vec2(.45, 1.4)));
              float petals = smoothstep(.56, .86, vnoise(flowP * 4.2 + vec2(-tWrap * flowSpeed * 1.4, 9.3)));
              float hanaCov = clamp(ribbon * petals * hanaFade * .60, 0., .50);
              vec3 hanaCol = vec3(.56, .40, .46) * (ambient * .88 + vec3(.12, .08, .08) * uCity);
              float hLuma = dot(hanaCol, vec3(.2126, .7152, .0722));
              if (hLuma > .88) {
                float hSoft = .88 + (.14 * (hLuma - .88)) / (.14 + (hLuma - .88));
                hanaCol *= hSoft / max(hLuma, 1e-4);
              }
              col = mix(col, hanaCol, hanaCov);
            }
          }
        }
        #ifdef WATER_TIDAL_SEA
        // Single seaSurface call site prevents FXC from inlining two full copies of the sea shader.
        if (baySea || vTidal > .001) {
          vec3 sea = seaSurface(q, footprint, planeY, wake);
          col = baySea ? sea : mix(col, sea, vTidal);
        }
        #endif
        vec3 shaded = applyValleyMist(applyHaze(col, vec3(0.), vWorld), vWorld);
        if (uHorizonFade > .5) shaded = fadeHorizon(shaded, vWorld);
        gl_FragColor = vec4(shaded, 1.);
      }
    `,
  });
  material.customProgramCacheKey = () => (roadCut ? 'water-road-cut' : tidalSea ? 'water-tidal-sea' : 'water-solid');
  Object.assign(material.defaultAttributeValues, { aTidal: [0] });
  return material;
}

export type BiwaSurface = THREE.Group & {
  refit: (ground: (x: number, z: number) => number, releaseAfterUpload?: boolean) => void;
  refitAsync: (ground: (x: number, z: number) => number, releaseAfterUpload?: boolean) => Promise<void>;
  releaseStaticBuffers?: () => void;
};

// Recursively bisect river triangles whose longest edge exceeds maxEdge so refit(ground)
// tracks interior DEM bulges across wide channels instead of letting terrain poke through up close.
function subdivideWaterTriangles(raw: Float32Array, maxEdge: number | ((x: number, z: number) => number), defaultY: number): Float32Array<ArrayBuffer> {
  const out: number[] = [];
  const stack: number[] = [];
  for (let i = 0; i < raw.length; i += 9) {
    stack.push(raw[i], raw[i + 2], raw[i + 3], raw[i + 5], raw[i + 6], raw[i + 8]);
    while (stack.length) {
      const cz = stack.pop()!, cx = stack.pop()!;
      const bz = stack.pop()!, bx = stack.pop()!;
      const az = stack.pop()!, ax = stack.pop()!;
      const limit = typeof maxEdge === 'number' ? maxEdge : maxEdge((ax + bx + cx) / 3, (az + bz + cz) / 3);
      const maxSq = limit * limit;
      const ab = (bx - ax) * (bx - ax) + (bz - az) * (bz - az);
      const bc = (cx - bx) * (cx - bx) + (cz - bz) * (cz - bz);
      const ca = (ax - cx) * (ax - cx) + (az - cz) * (az - cz);
      if (ab <= maxSq && bc <= maxSq && ca <= maxSq) {
        out.push(ax, defaultY, az, bx, defaultY, bz, cx, defaultY, cz);
      } else if (ab >= bc && ab >= ca) {
        const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5;
        stack.push(ax, az, mx, mz, cx, cz, mx, mz, bx, bz, cx, cz);
      } else if (bc >= ca) {
        const mx = (bx + cx) * 0.5, mz = (bz + cz) * 0.5;
        stack.push(ax, az, bx, bz, mx, mz, ax, az, mx, mz, cx, cz);
      } else {
        const mx = (cx + ax) * 0.5, mz = (cz + az) * 0.5;
        stack.push(ax, az, bx, bz, mx, mz, bx, bz, cx, cz, mx, mz);
      }
    }
  }
  return new Float32Array(out);
}

async function subdivideWaterTrianglesAsync(raw: Float32Array, maxEdge: number | ((x: number, z: number) => number), defaultY: number): Promise<Float32Array<ArrayBuffer>> {
  const out: number[] = [];
  const stack: number[] = [];
  let sliceStart = performance.now();
  let ops = 0;
  for (let i = 0; i < raw.length; i += 9) {
    stack.push(raw[i], raw[i + 2], raw[i + 3], raw[i + 5], raw[i + 6], raw[i + 8]);
    while (stack.length) {
      const cz = stack.pop()!, cx = stack.pop()!;
      const bz = stack.pop()!, bx = stack.pop()!;
      const az = stack.pop()!, ax = stack.pop()!;
      const limit = typeof maxEdge === 'number' ? maxEdge : maxEdge((ax + bx + cx) / 3, (az + bz + cz) / 3);
      const maxSq = limit * limit;
      const ab = (bx - ax) * (bx - ax) + (bz - az) * (bz - az);
      const bc = (cx - bx) * (cx - bx) + (cz - bz) * (cz - bz);
      const ca = (ax - cx) * (ax - cx) + (az - cz) * (az - cz);
      if (ab <= maxSq && bc <= maxSq && ca <= maxSq) {
        out.push(ax, defaultY, az, bx, defaultY, bz, cx, defaultY, cz);
      } else if (ab >= bc && ab >= ca) {
        const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5;
        stack.push(ax, az, mx, mz, cx, cz, mx, mz, bx, bz, cx, cz);
      } else if (bc >= ca) {
        const mx = (bx + cx) * 0.5, mz = (bz + cz) * 0.5;
        stack.push(ax, az, bx, bz, mx, mz, ax, az, mx, mz, cx, cz);
      } else {
        const mx = (cx + ax) * 0.5, mz = (cz + az) * 0.5;
        stack.push(ax, az, bx, bz, mx, mz, bx, bz, cx, cz, mx, mz);
      }
      if ((++ops & 255) === 0 && !hasFrameBudget(performance.now() - sliceStart)) {
        await yieldFrameWork(performance.now() - sliceStart);
        sliceStart = performance.now();
      }
    }
  }
  return new Float32Array(out);
}

function flatRingToVec2(ring: readonly number[]): THREE.Vector2[] {
  const out: THREE.Vector2[] = [];
  for (let i = 0; i < ring.length; i += 2) out.push(new THREE.Vector2(ring[i], ring[i + 1]));
  return out;
}

function lakeYogoPositions(): Float32Array<ArrayBuffer> {
  const contour = flatRingToVec2(LAKE_YOGO_OUTER);
  const holes = LAKE_YOGO_HOLES.map(flatRingToVec2);
  const allPts = [contour, ...holes].flat();
  const tris = THREE.ShapeUtils.triangulateShape(contour, holes);
  const raw = new Float32Array(tris.length * 9);
  let k = 0;
  for (const [i0, i1, i2] of tris) {
    const a = allPts[i0], b = allPts[i1], c = allPts[i2];
    // Guarantee upward (+Y) CCW winding in XZ (negative 2D cross product (b-a)x(c-a) yields +Y normal)
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const p1 = cross > 0 ? c : b;
    const p2 = cross > 0 ? b : c;
    raw[k++] = a.x; raw[k++] = YOGO_WATER_LEVEL; raw[k++] = a.y;
    raw[k++] = p1.x; raw[k++] = YOGO_WATER_LEVEL; raw[k++] = p1.y;
    raw[k++] = p2.x; raw[k++] = YOGO_WATER_LEVEL; raw[k++] = p2.y;
  }
  return subdivideWaterTriangles(raw, 24, YOGO_WATER_LEVEL);
}

// The lake and the Seta reach above the weir share a surveyed 84.6 m surface, plus Lake Yogo (132.8 m).
// Conforming edge vertices to the actual terrain grid and keeping continuous surface clearance
// prevents coarse shoreline slopes from shrinking Lake Biwa up close or burying the Seta River.
export async function biwaSurface(env:Env,roads:WaterRoads,initialGround?:(x:number,z:number)=>number):Promise<BiwaSurface>{
  const bytes=await loadBinary('kansai/biwa-water.bin'),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const group=new THREE.Group() as BiwaSurface;
  group.name='lake-biwa-and-seta';
  const parts:{geometry:THREE.BufferGeometry;kind:'biwa'|'seta'|'yogo'}[]=[];
  // Seta-no-Karahashi bridge centerline endpoints in local metres (deck height = 88.37-88.43 m).
  const karaW=toLocal(34.9733849,135.9049509),karaE=toLocal(34.9727382,135.9075769);
  const karaDx=karaE.x-karaW.x,karaDz=karaE.z-karaW.z,karaLen2=karaDx*karaDx+karaDz*karaDz;
  const smooth01=(t:number)=>{const c=Math.max(0,Math.min(1,t));return c*c*(3-2*c);};
  const karahashiDist=(x:number,z:number)=>{
    const u=Math.max(-0.1,Math.min(1.1,((x-karaW.x)*karaDx+(z-karaW.z)*karaDz)/karaLen2));
    return Math.hypot(x-(karaW.x+karaDx*u),z-(karaW.z+karaDz*u));
  };
  let offset=8;
  for(const [i,profile] of [[0,[2,.83,.56]],[1,[1,-.16,.987]]] as const){
    const count=view.getUint32(4*i,true);
    let positions=new Float32Array(count*3);
    let sliceStart = performance.now();
    for(let n=0;n<count;n++){
      positions[n*3]=view.getFloat32(offset,true);
      positions[n*3+1]=85;
      positions[n*3+2]=view.getFloat32(offset+4,true);
      offset+=8;
      if((n&1023)===1023 && !hasFrameBudget(performance.now()-sliceStart)){
        await yieldFrameWork(performance.now()-sliceStart);
        sliceStart=performance.now();
      }
    }
    const isRiver=i===1;
    // Subdivide river triangles adaptively: 24 m across coarse-DEM Seta Gorge (x > 7000) and
    // 38 m across the finer 30 m Kyoto DEM (Uji River, Three-River Confluence, upper Yodo River).
    if(isRiver)positions=await subdivideWaterTrianglesAsync(positions,(x)=>x>7000?24:38,85);
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
    if(isRiver){
      // Suppress vertex camera-pull right underneath Seta-no-Karahashi's low 88.37 m timber/concrete deck,
      // and orient downstream flow per reach (Seta south, Uji west-northwest, Confluence/Yodo southwest).
      const vCount=positions.length/3;
      const stable=new Float32Array(vCount);
      const flow=new Float32Array(vCount*3);
      sliceStart=performance.now();
      for(let n=0;n<vCount;n++){
        const vx=positions[n*3],vz=positions[n*3+2];
        const dBridge=karahashiDist(vx,vz);
        stable[n]=dBridge<76?1-smooth01((dBridge-26)/50):0;
        let fx=-0.68,fz=0.73; // Fushimi / Three-River Confluence / Yodo: southwest
        if(vx>11500 && vz<9800){fx=-0.08;fz=0.997;} // Seta upper & Nango: south
        else if(vx>1500){fx=-0.85;fz=-0.52;} // Amagase / Uji River: west-northwest
        flow[n*3]=1;flow[n*3+1]=fx;flow[n*3+2]=fz;
        if((n&1023)===1023 && !hasFrameBudget(performance.now()-sliceStart)){
          await yieldFrameWork(performance.now()-sliceStart);
          sliceStart=performance.now();
        }
      }
      geometry.setAttribute('aStable',new THREE.BufferAttribute(stable,1));
      geometry.setAttribute('aWater',new THREE.BufferAttribute(flow,3));
    }
    geometry.computeBoundingSphere();
    // Release static flow/stability attributes on upload; keep position until regional refit completes.
    releaseGeometryOnUpload(geometry,{keep:['position']});
    // Keep tight near-shore uWaterBias=0.35 while uClearance & refit(ground) prevent terrain from burying the channel.
    // Both Lake Biwa and Seta-Uji-Yodo apply polygonOffset and disable Kyoto road-mask discards so rivers stay continuous.
    const material=waterMaterial(env,roads,.35,true,{roadCut:false,horizonFade:true});
    material.polygonOffset=true;
    if(isRiver){
      material.polygonOffsetFactor=-2;
      material.polygonOffsetUnits=-5;
    }else{
      material.polygonOffsetFactor=-3;
      material.polygonOffsetUnits=-10;
      Object.assign(material.defaultAttributeValues,{aStable:[0],aWater:[...profile]});
    }
    const mesh=new THREE.Mesh(geometry,material);
    mesh.name=isRiver?'seta-river':'lake-biwa';
    if(isRiver)mesh.renderOrder=15;
    group.add(mesh);
    parts.push({geometry,kind:isRiver?'seta':'biwa'});
  }
  // Lake Yogo (余呉湖 / 鏡湖) — ultra-calm mountain-rimmed mirror lake north of Lake Biwa.
  {
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(lakeYogoPositions(),3));
    geometry.computeBoundingSphere();
    releaseGeometryOnUpload(geometry,{keep:['position']});
    const material=waterMaterial(env,roads,.35,true,{roadCut:false,horizonFade:true});
    material.polygonOffset=true;
    material.polygonOffsetFactor=-2;
    material.polygonOffsetUnits=-6;
    Object.assign(material.defaultAttributeValues,{aStable:[0.92],aWater:[2,.83,.56]});
    const mesh=new THREE.Mesh(geometry,material);
    mesh.name='lake-yogo';
    group.add(mesh);
    parts.push({geometry,kind:'yogo'});
  }
  const refitVertex=(arr:Float32Array,i:number,kind:'biwa'|'seta'|'yogo',ground:(x:number,z:number)=>number)=>{
    if(kind==='seta'){
      const x=arr[i],z=arr[i+2];
      const g0=ground(x,z);
      // Sample at half the subdivided triangle edge (14 m) and bound the lift so coarse
      // 100 m DEM creases stay submerged without ever climbing steep gorge walls.
      const gx=0.5*(ground(x-14,z)+ground(x+14,z));
      const gz=0.5*(ground(x,z-14)+ground(x,z+14));
      const coarseSeta=x>7000;
      const chord=Math.min(g0+(coarseSeta?1.2:0.55),Math.max(g0,gx,gz));
      // Match Lake Biwa's 85 m floor exclusively at the upper Seta River exit (x > 11000).
      const lakeBlend=x>11000?1-smooth01((z-2400)/1800):0;
      const lift=coarseSeta?0.72:0.48;
      let y=Math.max(g0+lift,chord+(coarseSeta?0.55:0.40));
      if(lakeBlend>0)y=Math.max(y,85*lakeBlend+(g0+lift)*(1-lakeBlend));
      // Keep water cleanly below Seta-no-Karahashi's 88.37-88.43 m deck in the immediate 26 m bridge corridor.
      const dBridge=karahashiDist(x,z);
      if(dBridge<76){
        const under=Math.min(87.98,Math.max(87.65,g0+0.25));
        y=under+(y-under)*smooth01((dBridge-26)/50);
      }
      arr[i+1]=y;
    }else{
      const base=kind==='yogo'?YOGO_WATER_LEVEL:85;
      const cap=kind==='yogo'?YOGO_WATER_LEVEL+0.45:86.2;
      const lift=kind==='yogo'?0.35:.25;
      const g=ground(arr[i],arr[i+2]);
      arr[i+1]=Math.min(cap,Math.max(base,g+lift));
    }
  };
  const releaseStaticBuffers=()=>{
    for(const {geometry} of parts)releaseGeometryOnUpload(geometry);
  };
  const refit=(ground:(x:number,z:number)=>number,releaseAfterUpload=true)=>{
    for(const {geometry,kind} of parts){
      const attr=geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr=attr.array as Float32Array;
      if(arr.length===0)continue;
      for(let i=0;i<arr.length;i+=3)refitVertex(arr,i,kind,ground);
      attr.needsUpdate=true;
      geometry.computeBoundingSphere();
      if(releaseAfterUpload)releaseGeometryOnUpload(geometry);
    }
  };
  const refitAsync=async(ground:(x:number,z:number)=>number,releaseAfterUpload=true)=>{
    let sliceStart=performance.now();
    for(const {geometry,kind} of parts){
      const attr=geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr=attr.array as Float32Array;
      if(arr.length===0)continue;
      for(let i=0;i<arr.length;i+=3){
        refitVertex(arr,i,kind,ground);
        if(((i/3)&255)===255 && !hasFrameBudget(performance.now()-sliceStart)){
          await yieldFrameWork(performance.now()-sliceStart);
          sliceStart=performance.now();
        }
      }
      attr.needsUpdate=true;
      geometry.computeBoundingSphere();
      if(releaseAfterUpload)releaseGeometryOnUpload(geometry);
    }
  };
  // Initial Kyoto-DEM fit keeps position alive so a later regional-DEM refitAsync() can still update heights.
  if(initialGround)await refitAsync(initialGround,false);
  group.refit=refit;
  group.refitAsync=refitAsync;
  group.releaseStaticBuffers=releaseStaticBuffers;
  return group;
}

/**
 * Exact runway-aligned offshore airport island footprints for Kobe Airport (UKB) and Kansai
 * International Airport (KIX Islands 1 & 2), matching regional-ground.ts:256-267.
 * Inset > 0 shrinks inward so surrounding seawall channels remain wet while runways stay dry.
 */
function inOffshoreAirportIsland(x: number, z: number, inset = 25): boolean {
  const ukbDx = x + 48893, ukbDz = z - 41148;
  const ukbAlong = ukbDx * 0.996 - ukbDz * 0.094;
  const ukbAcross = ukbDx * 0.094 + ukbDz * 0.996;
  if (ukbAlong > -1440 + inset && ukbAlong < 1470 - inset && ukbAcross > -585 + inset && ukbAcross < 185 - inset) {
    return true;
  }
  const kix1Dx = x + 47055, kix1Dz = z - 63937;
  const kix1Along = kix1Dx * 0.775 - kix1Dz * 0.632;
  const kix1Across = kix1Dx * 0.632 + kix1Dz * 0.775;
  if (kix1Along > -2260 + inset && kix1Along < 2360 - inset && kix1Across > -1060 + inset && kix1Across < 280 - inset) {
    return true;
  }
  const kix2Dx = x + 48967, kix2Dz = z - 62538;
  const kix2Along = kix2Dx * 0.775 - kix2Dz * 0.632;
  const kix2Across = kix2Dx * 0.632 + kix2Dz * 0.775;
  return kix2Along > -2420 + inset && kix2Along < 2620 - inset && kix2Across > -360 + inset && kix2Across < 1120 - inset;
}

const TIDAL_SPLIT_THRESHOLD = 0.15;
const TIDAL_SPLIT_MAX_DEPTH = 3;

function subdivideTidalRiverTriangles(
  positions: Float32Array,
  profiles: Float32Array,
  tidal: Float32Array,
  evalTidal: (x: number, z: number) => number,
): { positions: Float32Array; profiles: Float32Array; tidal: Float32Array } {
  const vCount = tidal.length;
  let needsSplit = false;
  for (let i = 0; i + 2 < vCount; i += 3) {
    const t0 = tidal[i], t1 = tidal[i + 1], t2 = tidal[i + 2];
    if (Math.max(t0, t1, t2) - Math.min(t0, t1, t2) > TIDAL_SPLIT_THRESHOLD) {
      needsSplit = true;
      break;
    }
  }
  if (!needsSplit) return { positions, profiles, tidal };

  const outPos: number[] = [];
  const outProf: number[] = [];
  const outTidal: number[] = [];
  type TriItem = [
    number, number, number, number, number, number,
    number, number, number, number, number, number,
    number, number, number, number, number, number,
    number,
  ];
  const stack: TriItem[] = [];

  const midDir = (ax: number, az: number, bx: number, bz: number): [number, number] => {
    const mx = (ax + bx) * 0.5;
    const mz = (az + bz) * 0.5;
    const len = Math.hypot(mx, mz);
    return len > 1e-6 ? [mx / len, mz / len] : [ax, az];
  };

  for (let i = 0; i + 2 < vCount; i += 3) {
    const p0 = i * 3, p1 = (i + 1) * 3, p2 = (i + 2) * 3;
    const t0 = tidal[i], t1 = tidal[i + 1], t2 = tidal[i + 2];
    if (Math.max(t0, t1, t2) - Math.min(t0, t1, t2) <= TIDAL_SPLIT_THRESHOLD) {
      outPos.push(
        positions[p0], positions[p0 + 1], positions[p0 + 2],
        positions[p1], positions[p1 + 1], positions[p1 + 2],
        positions[p2], positions[p2 + 1], positions[p2 + 2],
      );
      outProf.push(
        profiles[p0], profiles[p0 + 1], profiles[p0 + 2],
        profiles[p1], profiles[p1 + 1], profiles[p1 + 2],
        profiles[p2], profiles[p2 + 1], profiles[p2 + 2],
      );
      outTidal.push(t0, t1, t2);
      continue;
    }
    stack.push([
      positions[p0], positions[p0 + 1], positions[p0 + 2], profiles[p0 + 1], profiles[p0 + 2], t0,
      positions[p1], positions[p1 + 1], positions[p1 + 2], profiles[p1 + 1], profiles[p1 + 2], t1,
      positions[p2], positions[p2 + 1], positions[p2 + 2], profiles[p2 + 1], profiles[p2 + 2], t2,
      0,
    ]);
    while (stack.length) {
      const [
        ax, ay, az, afx, afz, at,
        bx, by, bz, bfx, bfz, bt,
        cx, cy, cz, cfx, cfz, ct,
        depth,
      ] = stack.pop()!;
      if (Math.max(at, bt, ct) - Math.min(at, bt, ct) <= TIDAL_SPLIT_THRESHOLD || depth >= TIDAL_SPLIT_MAX_DEPTH) {
        outPos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
        outProf.push(1, afx, afz, 1, bfx, bfz, 1, cfx, cfz);
        outTidal.push(at, bt, ct);
        continue;
      }
      const ab = (bx - ax) * (bx - ax) + (bz - az) * (bz - az);
      const bc = (cx - bx) * (cx - bx) + (cz - bz) * (cz - bz);
      const ca = (ax - cx) * (ax - cx) + (az - cz) * (az - cz);
      if (ab >= bc && ab >= ca) {
        const mx = (ax + bx) * 0.5, my = (ay + by) * 0.5, mz = (az + bz) * 0.5;
        const [mfx, mfz] = midDir(afx, afz, bfx, bfz);
        const mt = evalTidal(mx, mz);
        stack.push(
          [ax, ay, az, afx, afz, at, mx, my, mz, mfx, mfz, mt, cx, cy, cz, cfx, cfz, ct, depth + 1],
          [mx, my, mz, mfx, mfz, mt, bx, by, bz, bfx, bfz, bt, cx, cy, cz, cfx, cfz, ct, depth + 1],
        );
      } else if (bc >= ca) {
        const mx = (bx + cx) * 0.5, my = (by + cy) * 0.5, mz = (bz + cz) * 0.5;
        const [mfx, mfz] = midDir(bfx, bfz, cfx, cfz);
        const mt = evalTidal(mx, mz);
        stack.push(
          [ax, ay, az, afx, afz, at, bx, by, bz, bfx, bfz, bt, mx, my, mz, mfx, mfz, mt, depth + 1],
          [ax, ay, az, afx, afz, at, mx, my, mz, mfx, mfz, mt, cx, cy, cz, cfx, cfz, ct, depth + 1],
        );
      } else {
        const mx = (cx + ax) * 0.5, my = (cy + ay) * 0.5, mz = (cz + az) * 0.5;
        const [mfx, mfz] = midDir(cfx, cfz, afx, afz);
        const mt = evalTidal(mx, mz);
        stack.push(
          [ax, ay, az, afx, afz, at, bx, by, bz, bfx, bfz, bt, mx, my, mz, mfx, mfz, mt, depth + 1],
          [bx, by, bz, bfx, bfz, bt, cx, cy, cz, cfx, cfz, ct, mx, my, mz, mfx, mfz, mt, depth + 1],
        );
      }
    }
  }
  return {
    positions: new Float32Array(outPos),
    profiles: new Float32Array(outProf),
    tidal: new Float32Array(outTidal),
  };
}

/** Persistent Osaka Bay harbor basins, Yodo/Kanzaki/Okawa/Ajigawa/Kizugawa/Yamatogawa/Mukogawa rivers & Kobe Port. */
export async function osakaWaterSurface(env:Env,roads:WaterRoads,initialGround?:(x:number,z:number)=>number):Promise<BiwaSurface>{
  const bytes=await loadBinary('kansai/osaka-water.bin'),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const bayVerts=view.getUint32(0,true);
  const riverVerts=view.getUint32(4,true);
  const group=new THREE.Group() as BiwaSurface;
  group.name='osaka-bay-and-rivers';
  const parts:{geometry:THREE.BufferGeometry;isBay:boolean}[]=[];

  let offset=8,sliceStart=performance.now();
  let rawBayPositions:Float32Array|undefined;
  // Part 0: Osaka Bay / harbor basins (code 5100) — keep all municipal harbors (Kobe, Suma, Sakai,
  // Izumiotsu, Kishiwada, Izumisano) and skip only triangles inside the 3 offshore runway OBBs.
  if(bayVerts>0){
    const raw:number[]=[];
    for(let n=0;n+2<bayVerts;n+=3){
      const x0=view.getFloat32(offset,true),z0=view.getFloat32(offset+4,true);
      const x1=view.getFloat32(offset+8,true),z1=view.getFloat32(offset+12,true);
      const x2=view.getFloat32(offset+16,true),z2=view.getFloat32(offset+20,true);
      offset+=24;
      const cx=(x0+x1+x2)/3,cz=(z0+z1+z2)/3;
      if(inOffshoreAirportIsland(cx,cz,25))continue;
      raw.push(x0,0.35,z0,x1,0.35,z1,x2,0.35,z2);
      if(((n/3)&511)===511 && !hasFrameBudget(performance.now()-sliceStart)){
        await yieldFrameWork(performance.now()-sliceStart);
        sliceStart=performance.now();
      }
    }
    offset=8+bayVerts*8;
    if(raw.length){
      rawBayPositions=new Float32Array(raw);
      const subdivided=await subdivideWaterTrianglesAsync(rawBayPositions,160,0.35);
      const kept:number[]=[];
      for(let i=0;i<subdivided.length;i+=9){
        const cx=(subdivided[i]+subdivided[i+3]+subdivided[i+6])/3;
        const cz=(subdivided[i+2]+subdivided[i+5]+subdivided[i+8])/3;
        if(inOffshoreAirportIsland(cx,cz,25))continue;
        kept.push(
          subdivided[i],subdivided[i+1],subdivided[i+2],
          subdivided[i+3],subdivided[i+4],subdivided[i+5],
          subdivided[i+6],subdivided[i+7],subdivided[i+8],
        );
      }
      if(kept.length){
        const positions=new Float32Array(kept);
        const geometry=new THREE.BufferGeometry();
        geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
        geometry.computeBoundingSphere();
        // Flat coastal harbor water uses tight depth offset without tall camera-pull so it never pokes through seawalls or airports.
        const material=waterMaterial(env,roads,1.1,false,{roadCut:false,horizonFade:true,tidalSea:true});
        material.polygonOffset=true;
        material.polygonOffsetFactor=-1;
        material.polygonOffsetUnits=-4;
        Object.assign(material.defaultAttributeValues,{aStable:[0.95],aWater:[3,0.8,0.6]});
        const mesh=new THREE.Mesh(geometry,material);
        mesh.name='osaka-bay-harbors';
        group.add(mesh);
        parts.push({geometry,isBay:true});
      }
    }
  }

  // Part 1: Major rivers & canals (code 5200) — directional downstream flow stored per triangle vertex.
  if(riverVerts>0){
    const rawPositions=new Float32Array(riverVerts*3);
    const rawProfiles=new Float32Array(riverVerts*3);
    const dirOffset=8+bayVerts*8+riverVerts*8;
    for(let n=0;n<riverVerts;n++){
      rawPositions[n*3]=view.getFloat32(offset,true);
      rawPositions[n*3+1]=0.4;
      rawPositions[n*3+2]=view.getFloat32(offset+4,true);
      offset+=8;
      const fx=view.getInt8(dirOffset+n*2)/127;
      const fz=view.getInt8(dirOffset+n*2+1)/127;
      const len=Math.hypot(fx,fz)||1;
      rawProfiles[n*3]=1;
      rawProfiles[n*3+1]=fx/len;
      rawProfiles[n*3+2]=fz/len;
      if((n&511)===511 && !hasFrameBudget(performance.now()-sliceStart)){
        await yieldFrameWork(performance.now()-sliceStart);
        sliceStart=performance.now();
      }
    }
    const rawTidal=computeRiverTidalWeights(rawPositions,rawBayPositions);
    const evalTidal=createRiverTidalEvaluator(rawBayPositions);
    const {positions,profiles,tidal}=subdivideTidalRiverTriangles(rawPositions,rawProfiles,rawTidal,evalTidal);
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
    geometry.setAttribute('aWater',new THREE.BufferAttribute(profiles,3));
    geometry.setAttribute('aTidal',new THREE.BufferAttribute(tidal,1));
    geometry.computeBoundingSphere();
    const material=waterMaterial(env,roads,1.2,false,{roadCut:false,horizonFade:true,tidalSea:true});
    material.polygonOffset=true;
    material.polygonOffsetFactor=-2;
    material.polygonOffsetUnits=-5;
    Object.assign(material.defaultAttributeValues,{aStable:[0]});
    const mesh=new THREE.Mesh(geometry,material);
    mesh.name='osaka-rivers';
    group.add(mesh);
    parts.push({geometry,isBay:false});
  }

  const refitVertex=(arr:Float32Array,i:number,isBay:boolean,ground:(x:number,z:number)=>number)=>{
    const x=arr[i],z=arr[i+2];
    const g0=ground(x,z);
    if(isBay){
      // Sample local 4-neighbor chord so subdivided harbor meshes stay cleanly above 200 m DEM slopes,
      // while keeping the tight 1.6 m cap inside the 3 offshore airport island footprints.
      const gx=0.5*(ground(x-20,z)+ground(x+20,z));
      const gz=0.5*(ground(x,z-20)+ground(x,z+20));
      const chord=Math.max(g0,gx,gz);
      const cap=inOffshoreAirportIsland(x,z,0)?1.6:8.0;
      arr[i+1]=Math.min(cap,Math.max(0.25,chord+0.35));
    }else{
      arr[i+1]=Math.max(0.35,g0+0.48);
    }
  };
  const releaseStaticBuffers=()=>{
    for(const {geometry} of parts)releaseGeometryOnUpload(geometry);
  };
  const refit=(ground:(x:number,z:number)=>number,releaseAfterUpload=true)=>{
    for(const {geometry,isBay} of parts){
      const attr=geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr=attr.array as Float32Array;
      if(arr.length===0)continue;
      for(let i=0;i<arr.length;i+=3)refitVertex(arr,i,isBay,ground);
      attr.needsUpdate=true;
      geometry.computeBoundingSphere();
      if(releaseAfterUpload)releaseGeometryOnUpload(geometry);
    }
  };
  const refitAsync=async(ground:(x:number,z:number)=>number,releaseAfterUpload=true)=>{
    let start=performance.now();
    for(const {geometry,isBay} of parts){
      const attr=geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr=attr.array as Float32Array;
      if(arr.length===0)continue;
      for(let i=0;i<arr.length;i+=3){
        refitVertex(arr,i,isBay,ground);
        if(((i/3)&255)===255 && !hasFrameBudget(performance.now()-start)){
          await yieldFrameWork(performance.now()-start);
          start=performance.now();
        }
      }
      attr.needsUpdate=true;
      geometry.computeBoundingSphere();
      if(releaseAfterUpload)releaseGeometryOnUpload(geometry);
    }
  };
  if(initialGround){
    // Constructed against final regional DEM: release position, aWater & aTidal immediately on first GPU upload.
    await refitAsync(initialGround,true);
  }else{
    // No initial ground supplied yet: release static flow/tidal attributes on upload, keep position for later refit.
    for(const {geometry} of parts)releaseGeometryOnUpload(geometry,{keep:['position']});
  }
  group.refit=refit;
  group.refitAsync=refitAsync;
  group.releaseStaticBuffers=releaseStaticBuffers;
  return group;
}

export function buildWater(env:Env,hf:Heightfield,lines:LineFeature[],roads:WaterRoads,
  regionalEdge=18,channel?:KamoChannel,regionalSurface=false) {
  const steps=waterSteps(env,hf,lines,roads,regionalEdge,channel,regionalSurface);
  for(;;){const step=steps.next();if(step.done)return step.value;}
}

/** Prepare regional water in short tasks and discard superseded work before making a mesh. */
export async function buildWaterAsync(env:Env,hf:Heightfield,lines:LineFeature[],roads:WaterRoads,
  regionalEdge:number,channel:KamoChannel|undefined,regionalSurface:boolean,current:()=>boolean) {
  const steps=waterSteps(env,hf,lines,roads,regionalEdge,channel,regionalSurface);
  try {
    while(current()){
      const start=performance.now();
      do {const step=steps.next();if(step.done)return step.value;} while(current()&&hasFrameBudget(performance.now()-start));
      await yieldFrameWork(performance.now()-start);
    }
    return null;
  } finally {steps.return(undefined as never);}
}

function toVec(p: Float32Array) {
  const out: THREE.Vector2[] = [];
  for (let i = 0; i < p.length; i += 2) out.push(new THREE.Vector2(p[i], p[i + 1]));
  return out;
}
