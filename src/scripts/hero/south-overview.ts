import * as THREE from 'three';
import {CLOUD_SHADOW_GLSL,ENV_GLSL,type Env} from './env.ts';
import {VALLEY_MIST_GLSL} from './valley-mist-glsl.ts';
import type {Box} from './geo.ts';
import {releaseAttributeOnUpload} from './geometry-memory.ts';

export type OverviewBuilding = [number,number,number,number,number,number,number];

/**
 * 6-triangle unit box (top + 2 canonical walls rotated to face the camera in the vertex shader).
 * Cuts distant overview and horizon geometry by 50% vs BoxGeometry(1,1,1) with identical pixels.
 */
function facingBoxGeometry() {
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array([
    // +Z wall (CCW outward)
    -0.5, -0.5,  0.5,  0.5, -0.5,  0.5,  0.5,  0.5,  0.5,
    -0.5, -0.5,  0.5,  0.5,  0.5,  0.5, -0.5,  0.5,  0.5,
    // +X wall (CCW outward)
     0.5, -0.5,  0.5,  0.5, -0.5, -0.5,  0.5,  0.5, -0.5,
     0.5, -0.5,  0.5,  0.5,  0.5, -0.5,  0.5,  0.5,  0.5,
    // +Y top roof (CCW outward)
    -0.5,  0.5,  0.5,  0.5,  0.5,  0.5,  0.5,  0.5, -0.5,
    -0.5,  0.5,  0.5,  0.5,  0.5, -0.5, -0.5,  0.5, -0.5,
  ]);
  const nrm = new Float32Array([
    0, 0, 1,  0, 0, 1,  0, 0, 1,  0, 0, 1,  0, 0, 1,  0, 0, 1,
    1, 0, 0,  1, 0, 0,  1, 0, 0,  1, 0, 0,  1, 0, 0,  1, 0, 0,
    0, 1, 0,  0, 1, 0,  0, 1, 0,  0, 1, 0,  0, 1, 0,  0, 1, 0,
  ]);
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.computeBoundingSphere();
  return geo;
}

const OVERVIEW_VS = `varying vec3 vWorld;varying vec3 vNormal;varying vec3 vLocal;
      void main(){
        vec3 p=position;vec3 nLocal=normal;
        mat4 mi=modelMatrix*instanceMatrix;
        if(abs(nLocal.y)<.5){
          vec3 axis=normalize(mat3(mi)*nLocal);
          vec3 center=(mi*vec4(0.,0.,0.,1.)).xyz;
          if(dot(cameraPosition-center,axis)<0.){p.xz=-p.xz;nLocal.xz=-nLocal.xz;}
        }
        vec4 wp=mi*vec4(p,1.);vWorld=wp.xyz;vLocal=p;
        vNormal=normalize(mat3(mi)*nLocal);gl_Position=projectionMatrix*viewMatrix*wp;}`;

const OVERVIEW_SHADE_BODY = `vec3 n=normalize(vNormal);float bHash=fract(sin(dot(floor(vWorld.xz/14.),vec2(12.9898,78.233)))*43758.5453);float bHash2=fract(bHash*19.37);
        vec3 wallAlb=mix(vec3(.28,.26,.24),vec3(.42,.39,.35),bHash);
        vec3 roofAlb=mix(vec3(.14,.15,.17),vec3(.24,.21,.19),bHash2)*mix(1.,.55,uCity);
        vec3 albedo=n.y>.5?roofAlb:wallAlb;
        vec3 col=shade(albedo,n,vWorld,cloudShadow(vWorld));float wall=1.-step(.5,abs(n.y));
        float distCam=length(vWorld-cameraPosition);
        float winNear=1.-smoothstep(1400.,4400.,distCam);
        float winRow=step(.34,fract(vWorld.y/3.2));
        float winCol=step(.36,fract((vWorld.x+vWorld.z)/4.8));
        float roomSeed=fract(sin(dot(floor(vec2((vWorld.x+vWorld.z)/4.8,vWorld.y/3.2)),vec2(41.13,91.7)))*43758.5453);
        float winPattern=winRow*winCol*step(.26,roomSeed);
        float window=mix(.26+.24*bHash2,winPattern,winNear)*wall;
        float winNight=smoothstep(.18,.66,uCity);
        vec3 winColRgb=mix(vec3(.48,.30,.13),vec3(.46,.42,.33),smoothstep(.45,.88,bHash));
        vec3 emit=winColRgb*window*winNight*uLit*cityLightShimmer(vWorld);
        gl_FragColor=vec4(applyValleyMistEmit(applyHaze(col,emit,vWorld),emit,vWorld),1.);`;

const FADE_DURATION = 0.45;
const NOOP_RENDER = () => {};

/** Pure zero-discard overview shader for steady-state Early-Z (used by kyoto-horizon and settled overview tiles). */
function createSteadyOverviewMaterial(env: Env) {
  const material = new THREE.ShaderMaterial({
    uniforms: { ...env },
    vertexShader: OVERVIEW_VS,
    fragmentShader: `${ENV_GLSL} ${CLOUD_SHADOW_GLSL} ${VALLEY_MIST_GLSL}
      varying vec3 vWorld;varying vec3 vNormal;varying vec3 vLocal;
      void main(){${OVERVIEW_SHADE_BODY}}`,
  });
  material.customProgramCacheKey = () => 'south-overview-steady';
  return material;
}

/** Transient fade-in / detail-box clipping overview shader (swapped to steady material once fade-in settles). */
function createFadeOverviewMaterial(env: Env) {
  const uniforms={...env,uDetailBox:{value:new THREE.Vector4()},uDetailOn:{value:0},uFadeStart:{value:-10}};
  const material=new THREE.ShaderMaterial({uniforms,
    vertexShader:OVERVIEW_VS,
    fragmentShader:`${ENV_GLSL} ${CLOUD_SHADOW_GLSL} ${VALLEY_MIST_GLSL} uniform vec4 uDetailBox;uniform float uDetailOn;uniform float uFadeStart;
      varying vec3 vWorld;varying vec3 vNormal;varying vec3 vLocal;
      float overviewBayer4(vec2 p){
        vec2 q=mod(floor(p),4.);int idx=int(q.y)*4+int(q.x);float m=0.;
        if(idx==1)m=8.;else if(idx==2)m=2.;else if(idx==3)m=10.;
        else if(idx==4)m=12.;else if(idx==5)m=4.;else if(idx==6)m=14.;else if(idx==7)m=6.;
        else if(idx==8)m=3.;else if(idx==9)m=11.;else if(idx==10)m=1.;else if(idx==11)m=9.;
        else if(idx==12)m=15.;else if(idx==13)m=7.;else if(idx==14)m=13.;else if(idx==15)m=5.;
        return (m+.5)/16.;
      }
      void main(){if(uDetailOn>.5&&vWorld.x>=uDetailBox.x&&vWorld.z>=uDetailBox.y&&vWorld.x<uDetailBox.z&&vWorld.z<uDetailBox.w)discard;
        if(uFadeStart>=0.){float fade=clamp((uTime-uFadeStart)/.45,0.,1.);if(fade<.999&&overviewBayer4(gl_FragCoord.xy)>fade)discard;}
        ${OVERVIEW_SHADE_BODY}}`});
  material.customProgramCacheKey=()=>'south-overview-fade';
  return { material, uniforms };
}

function overlapsBox(a: Box, b: Box): boolean {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

function insideBox(a: Box, b: Box): boolean {
  return a[0] >= b[0] && a[1] >= b[1] && a[2] < b[2] && a[3] < b[3];
}

/** A compact sample of buildings, visible until detailed regional data replaces it. */
export function overviewBatch(env:Env,count:number) {
  const geometry=facingBoxGeometry();
  // Start on the pure zero-discard steady material so kyoto-horizon (which never uses uDetailOn
  // or uFadeStart) keeps hardware Early-Z without compiling or binding a discard shader.
  const steadyMat = createSteadyOverviewMaterial(env);
  let fadeMat: THREE.ShaderMaterial | null = null;
  let fadeUniforms: ReturnType<typeof createFadeOverviewMaterial>['uniforms'] | null = null;
  let detailOn = false;
  let fadeStart = -10;
  let fading = false;

  const ensureFadeMat = () => {
    if (!fadeMat) {
      const created = createFadeOverviewMaterial(env);
      fadeMat = created.material;
      fadeUniforms = created.uniforms;
    }
    return { material: fadeMat, uniforms: fadeUniforms! };
  };

  const mesh=new THREE.InstancedMesh(geometry,steadyMat,count);mesh.name='south-overview';

  const syncMaterial = () => {
    if (fading || detailOn) {
      mesh.material = ensureFadeMat().material;
    } else {
      mesh.material = steadyMat;
    }
  };

  const watchFadeDone = () => {
    if (!fading) {
      mesh.onAfterRender = NOOP_RENDER;
      return;
    }
    const now = env.uTime?.value ?? 0;
    if (now - fadeStart >= FADE_DURATION) {
      fading = false;
      fadeStart = -10;
      if (fadeUniforms) fadeUniforms.uFadeStart.value = -10;
      syncMaterial();
      mesh.onAfterRender = NOOP_RENDER;
    }
  };

  return {
    mesh,
    setFadeStart(t:number){
      fadeStart = t;
      if (t >= 0) {
        const f = ensureFadeMat();
        f.uniforms.uFadeStart.value = t;
        fading = true;
        syncMaterial();
        mesh.onAfterRender = watchFadeDone;
      } else {
        fading = false;
        if (fadeUniforms) fadeUniforms.uFadeStart.value = t;
        syncMaterial();
        mesh.onAfterRender = NOOP_RENDER;
      }
    },
    setDetailBox(box:Box|null){
      detailOn = Boolean(box);
      if (box) {
        const f = ensureFadeMat();
        f.uniforms.uDetailOn.value = 1;
        f.uniforms.uDetailBox.value.set(...box);
      } else if (fadeUniforms) {
        fadeUniforms.uDetailOn.value = 0;
      }
      syncMaterial();
      // The overview spans several regions; a partial detail box only hides overlapping blocks.
      mesh.visible=true;
    },
  };
}

/**
 * Ground every overview building cleanly into the terrain with a subterranean foundation skirt
 * matching `buildings.ts` (`FOOTING = 6 m`), so positive surveyed `offset` values (up to +7.5 m
 * on terraces/embankments) and wide footprints on slopes NEVER float above coarse DEM triangles
 * while preserving the exact roof elevation `g + offset + h`.
 */
function placeGroundedOverviewBox(
  dummy: THREE.Object3D,
  b: OverviewBuilding,
  ground: (x: number, z: number) => number,
) {
  const [x, z, w, d, h, angle, offset] = b;
  const g = ground(x, z);
  const topY = g + offset + h;
  const sink = Math.max(6, Math.min(10, Math.max(w, d) * 0.12));
  const baseY = Math.min(g, g + offset) - sink;
  const fullH = Math.max(h, topY - baseY);
  dummy.position.set(x, baseY + fullH * 0.5, z);
  dummy.rotation.set(0, -angle, 0);
  dummy.scale.set(w, fullH, d);
  dummy.updateMatrix();
}

export async function buildSouthOverview(env:Env,buildings:OverviewBuilding[],ground:(x:number,z:number)=>number) {
  const batch=overviewBatch(env,buildings.length),mesh=batch.mesh;
  const dummy=new THREE.Object3D();
  for(let i=0;i<buildings.length;i++){
    placeGroundedOverviewBox(dummy, buildings[i], ground);
    mesh.setMatrixAt(i,dummy.matrix);
    if(i && i%500===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
  }
  mesh.instanceMatrix.needsUpdate=true;
  mesh.computeBoundingSphere();
  releaseAttributeOnUpload(mesh.instanceMatrix);
  return batch;
}

/**
 * Spatially partitioned prefecture overview sharing one material and unit geometry so off-screen
 * tiles are frustum-culled instead of submitting the entire prefecture in one draw call.
 * Starts on the fade material for smooth 0.45 s pop-in, then swaps non-overlapping tiles to
 * the zero-discard steady material once fade-in completes to restore hardware Early-Z.
 */
export async function buildTiledOverview(
  env: Env,
  buildings: OverviewBuilding[],
  ground: (x: number, z: number) => number,
  tileSize = 6000,
) {
  const group = new THREE.Group();
  const { material: fadeMat, uniforms: fadeUniforms } = createFadeOverviewMaterial(env);
  const steadyMat = createSteadyOverviewMaterial(env);
  const sharedGeo = facingBoxGeometry();
  const tiles = new Map<string, OverviewBuilding[]>();
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    const key = `${Math.floor(b[0] / tileSize)},${Math.floor(b[1] / tileSize)}`;
    let list = tiles.get(key);
    if (!list) tiles.set(key, (list = []));
    list.push(b);
  }
  const dummy = new THREE.Object3D();
  const tileMeshes: { mesh: THREE.InstancedMesh; box: Box }[] = [];
  let processed = 0;
  for (const [key, list] of tiles) {
    const mesh = new THREE.InstancedMesh(sharedGeo, fadeMat, list.length);
    mesh.name = `overview-tile-${key}`;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const [x, z, w, d] = b;
      placeGroundedOverviewBox(dummy, b, ground);
      mesh.setMatrixAt(i, dummy.matrix);
      const r = Math.max(w, d) * 0.5;
      if (x - r < minX) minX = x - r;
      if (x + r > maxX) maxX = x + r;
      if (z - r < minZ) minZ = z - r;
      if (z + r > maxZ) maxZ = z + r;
      if (++processed % 500 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    releaseAttributeOnUpload(mesh.instanceMatrix);
    group.add(mesh);
    tileMeshes.push({ mesh, box: [minX, minZ, maxX, maxZ] });
  }

  let activeBox: Box | null = null;
  let fadeStart = -10;
  let fading = false;
  let fadeResolved = false;

  const applyTileMaterials = () => {
    for (let i = 0; i < tileMeshes.length; i++) {
      const t = tileMeshes[i];
      const hidden = Boolean(activeBox && insideBox(t.box, activeBox));
      t.mesh.visible = !hidden;
      if (hidden) continue;
      const needsClipOrFade = !fadeResolved || fading || Boolean(activeBox && overlapsBox(t.box, activeBox));
      t.mesh.material = needsClipOrFade ? fadeMat : steadyMat;
    }
  };

  const detachWatchers = () => {
    for (let i = 0; i < tileMeshes.length; i++) {
      tileMeshes[i].mesh.onAfterRender = NOOP_RENDER;
    }
  };

  const watchFadeDone = () => {
    if (fading) {
      const now = env.uTime?.value ?? 0;
      if (now - fadeStart < FADE_DURATION) return;
      fading = false;
      fadeStart = -10;
      fadeUniforms.uFadeStart.value = -10;
    }
    fadeResolved = true;
    applyTileMaterials();
    detachWatchers();
  };

  const attachWatchers = () => {
    for (let i = 0; i < tileMeshes.length; i++) {
      tileMeshes[i].mesh.onAfterRender = watchFadeDone;
    }
  };

  // Attach one-shot watcher so overviews without installOverview fade hook (e.g. osaka-towers-overview)
  // also promote to steadyMat right after their first frame.
  attachWatchers();

  return {
    mesh: group,
    setFadeStart(t: number) {
      fadeStart = t;
      fadeUniforms.uFadeStart.value = t;
      if (t >= 0) {
        fading = true;
        fadeResolved = true;
        applyTileMaterials();
        attachWatchers();
      } else {
        fading = false;
        fadeResolved = true;
        applyTileMaterials();
        detachWatchers();
      }
    },
    setDetailBox(box: Box | null) {
      activeBox = box;
      fadeUniforms.uDetailOn.value = box ? 1 : 0;
      if (box) fadeUniforms.uDetailBox.value.set(...box);
      group.visible = true;
      applyTileMaterials();
    },
  };
}
