import * as THREE from 'three';
import {CLOUD_SHADOW_GLSL,ENV_GLSL,type Env} from './env';
import type {Box} from './geo';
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

function createOverviewMaterial(env: Env) {
  const uniforms={...env,uDetailBox:{value:new THREE.Vector4()},uDetailOn:{value:0},uFadeStart:{value:-10}};
  const material=new THREE.ShaderMaterial({uniforms,
    vertexShader:`varying vec3 vWorld;varying vec3 vNormal;varying vec3 vLocal;
      void main(){
        vec3 p=position;vec3 nLocal=normal;
        mat4 mi=modelMatrix*instanceMatrix;
        if(abs(nLocal.y)<.5){
          vec3 axis=normalize(mat3(mi)*nLocal);
          vec3 center=(mi*vec4(0.,0.,0.,1.)).xyz;
          if(dot(cameraPosition-center,axis)<0.){p.xz=-p.xz;nLocal.xz=-nLocal.xz;}
        }
        vec4 wp=mi*vec4(p,1.);vWorld=wp.xyz;vLocal=p;
        vNormal=normalize(mat3(mi)*nLocal);gl_Position=projectionMatrix*viewMatrix*wp;}`,
    fragmentShader:`${ENV_GLSL} ${CLOUD_SHADOW_GLSL} uniform vec4 uDetailBox;uniform float uDetailOn;uniform float uFadeStart;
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
        vec3 n=normalize(vNormal);vec3 albedo=mix(vec3(.16,.16,.15),vec3(.22,.21,.19),step(.5,fract(sin(dot(floor(vWorld.xz/12.),vec2(12.9898,78.233)))*43758.5453)));
        vec3 col=shade(albedo,n,vWorld,cloudShadow(vWorld));float wall=1.-step(.5,abs(n.y));
        float window=step(.35,fract(vWorld.y/3.))*step(.4,fract((vWorld.x+vWorld.z)/5.))*wall;
        vec3 emit=vec3(.23,.15,.075)*window*uCity*uLit*cityLightShimmer(vWorld);
        gl_FragColor=vec4(applyHaze(col,emit,vWorld),1.);}`});
  material.customProgramCacheKey=()=>'south-overview';
  return { material, uniforms };
}

/** A compact sample of buildings, visible until detailed regional data replaces it. */
export function overviewBatch(env:Env,count:number) {
  const geometry=facingBoxGeometry();
  const { material, uniforms } = createOverviewMaterial(env);
  const mesh=new THREE.InstancedMesh(geometry,material,count);mesh.name='south-overview';
  return {mesh,setFadeStart(t:number){uniforms.uFadeStart.value=t;},setDetailBox(box:Box|null){
    uniforms.uDetailOn.value=box?1:0;if(box)uniforms.uDetailBox.value.set(...box);
    // The overview spans several regions; a partial detail box only hides overlapping blocks.
    mesh.visible=true;
  }};
}

export async function buildSouthOverview(env:Env,buildings:OverviewBuilding[],ground:(x:number,z:number)=>number) {
  const batch=overviewBatch(env,buildings.length),mesh=batch.mesh;
  const dummy=new THREE.Object3D();
  for(let i=0;i<buildings.length;i++){
    const [x,z,w,d,h,angle,offset]=buildings[i];dummy.position.set(x,ground(x,z)+offset+h/2,z);
    dummy.rotation.set(0,-angle,0);dummy.scale.set(w,h,d);dummy.updateMatrix();mesh.setMatrixAt(i,dummy.matrix);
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
 */
export async function buildTiledOverview(
  env: Env,
  buildings: OverviewBuilding[],
  ground: (x: number, z: number) => number,
  tileSize = 6000,
) {
  const group = new THREE.Group();
  const { material, uniforms } = createOverviewMaterial(env);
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
    const mesh = new THREE.InstancedMesh(sharedGeo, material, list.length);
    mesh.name = `overview-tile-${key}`;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const [x, z, w, d, h, angle, offset] = list[i];
      dummy.position.set(x, ground(x, z) + offset + h / 2, z);
      dummy.rotation.set(0, -angle, 0);
      dummy.scale.set(w, h, d);
      dummy.updateMatrix();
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
  return {
    mesh: group,
    setFadeStart(t: number) {
      uniforms.uFadeStart.value = t;
    },
    setDetailBox(box: Box | null) {
      uniforms.uDetailOn.value = box ? 1 : 0;
      if (box) uniforms.uDetailBox.value.set(...box);
      group.visible = true;
      for (let i = 0; i < tileMeshes.length; i++) {
        const t = tileMeshes[i];
        t.mesh.visible = !(box && t.box[0] >= box[0] && t.box[1] >= box[1] && t.box[2] < box[2] && t.box[3] < box[3]);
      }
    },
  };
}
