import * as THREE from 'three';
import { BUILDINGS_BOX, type Box } from './geo';
import { LINE, RAIL, type LineFeature } from './lines-data';

/** Road widths in metres for each GSI width rank (0 under 3 m … 4 over 19.5 m). */
export const ROAD_WIDTH = [3, 4.5, 9, 16, 24];

/** How the distances are stored in the field's 8-bit channels (see ROAD_GLSL). */
const NEAR = 8;
const SPAN = 40;
const CENTRE_SPAN = 32;

const roadFieldMaterials = new WeakMap<THREE.WebGLRenderer, THREE.ShaderMaterial>();

function getRoadFieldMaterial(renderer: THREE.WebGLRenderer): THREE.ShaderMaterial {
  let material = roadFieldMaterials.get(renderer);
  if (!material) {
    material = new THREE.ShaderMaterial({
      uniforms: { uBox: { value: new THREE.Vector4() } },
      vertexShader: /* glsl */ `
        attribute vec4 iSeg;
        attribute float iHalf;
        attribute float iKind;
        uniform vec4 uBox;
        varying vec2 vP;
        varying vec4 vSeg;
        varying float vHalf;
        varying float vKind;
        void main(){
          vec2 a = iSeg.xy, b = iSeg.zw;
          vec2 u = normalize(b - a);
          vec2 n = vec2(-u.y, u.x);
          float reach = iHalf + ${SPAN - NEAR}.;
          vec2 p = (position.x < 0. ? a - u * reach : b + u * reach) + n * position.y * reach;
          vP = p;
          vSeg = iSeg;
          vHalf = iHalf;
          vKind = iKind;
          vec2 uv = (p - uBox.xy) / (uBox.zw - uBox.xy);
          // texture rows run north to south like the aerial photos
          gl_Position = vec4(uv.x * 2. - 1., 1. - uv.y * 2., 0., 1.);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vP;
        varying vec4 vSeg;
        varying float vHalf;
        varying float vKind;
        void main(){
          vec2 a = vSeg.xy, ab = vSeg.zw - vSeg.xy;
          float t = clamp(dot(vP - a, ab) / dot(ab, ab), 0., 1.);
          float centre = length(vP - a - ab * t);
          float edge = clamp((centre - vHalf + ${NEAR}.) / ${SPAN}., 0., 1.);
          float far = 1.;
          if (vKind > 1.5) gl_FragColor = vec4(far, far, far, edge);
          else if (vKind > .5) gl_FragColor = vec4(edge, edge, clamp(centre / ${CENTRE_SPAN}., 0., 1.), far);
          else gl_FragColor = vec4(edge, far, far, far);
        }
      `,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MinEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
      // texture rows run the other way from the world's z, which flips every quad's winding
      side: THREE.DoubleSide,
    });
    roadFieldMaterials.set(renderer, material);
  }
  return material;
}

/**
 * A distance field of the streets, rendered once on the GPU: every road and railway segment is
 * drawn as a quad around it, the fragment shader works out the distance to the segment, and
 * MIN blending keeps the nearest. Distances interpolate smoothly between texels, so the terrain
 * shader can draw sharp road edges, kerbs and centre lines from a texture of ~3 m texels.
 *
 *   r  signed distance to the edge of the nearest road (negative on the road)
 *   g  the same for avenues only (13 m and wider)
 *   b  distance to the centre line of the nearest avenue
 *   a  signed distance to the edge of the nearest railway
 */
export function buildRoadField(
  renderer: THREE.WebGLRenderer,
  lines: LineFeature[],
  size: number,
  box: Box = BUILDINGS_BOX,
  resident = false,
  isBuilding?: (x: number, z: number) => boolean,
) {
  const [minX, minZ, maxX, maxZ] = box;
  const segs: number[] = [];
  for (const f of lines) {
    let half: number;
    let kind: number;
    let isMajorRoad = false;
    if (f.kind === LINE.road) {
      const rank = f.attr & 15;
      if (rank >= ROAD_WIDTH.length) continue;
      half = rank === 0 ? 1.15 : ROAD_WIDTH[rank] / 2;
      kind = rank >= 3 ? 1 : 0;
      isMajorRoad = rank >= 2 && (f.attr >> 4) !== 3;
    } else if (f.kind === LINE.rail) {
      // ballast for one or two tracks; elevated lines are drawn as structures elsewhere
      if (f.attr & RAIL.elevated) continue;
      half = f.attr & (RAIL.siding | RAIL.individual) ? 1.55 : f.attr & RAIL.multiple ? 5 : 2.6;
      kind = 2;
    } else continue;
    const p = f.pts;
    if (isMajorRoad && isBuilding) {
      // Subdivide long major-road segments and clamp terrain asphalt half-width against real building facades
      // (with a continuous +/-1 chunk envelope minimum so narrow alley gaps never create jagged asphalt bulges).
      const chunks: { ax: number; az: number; bx: number; bz: number; ux: number; uz: number; rawClear: number }[] = [];
      const probeMax = half + 2.4;
      for (let i = 0; i < p.length - 2; i += 2) {
        const x0 = p[i], z0 = p[i + 1], x1 = p[i + 2], z1 = p[i + 3];
        const dx = x1 - x0, dz = z1 - z0;
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.01) continue;
        const ux = dx / segLen, uz = dz / segLen;
        const rx = uz, rz = -ux;
        const subCount = Math.max(1, Math.ceil(segLen / 18));
        for (let k = 0; k < subCount; k++) {
          const t0 = k / subCount;
          const t1 = (k + 1) / subCount;
          const ax = x0 + dx * t0, az = z0 + dz * t0;
          const bx = x0 + dx * t1, bz = z0 + dz * t1;
          const mx = 0.5 * (ax + bx), mz = 0.5 * (az + bz);
          if (mx < minX - 40 || mx > maxX + 40 || mz < minZ - 40 || mz > maxZ + 40) {
            chunks.push({ ax, az, bx, bz, ux, uz, rawClear: probeMax });
            continue;
          }
          const subLen = segLen / subCount;
          let minSide = probeMax;
          for (const alongFrac of [-0.36, 0, 0.36]) {
            const sx = mx + ux * (subLen * alongFrac);
            const sz = mz + uz * (subLen * alongFrac);
            for (const side of [-1, 1] as const) {
              for (let d = 1.5; d < minSide; d += 1.0) {
                if (isBuilding(sx + rx * (side * d), sz + rz * (side * d))) {
                  minSide = d > 1.5 && isBuilding(sx + rx * (side * (d - 0.5)), sz + rz * (side * (d - 0.5))) ? d - 0.5 : d;
                  break;
                }
              }
            }
          }
          chunks.push({ ax, az, bx, bz, ux, uz, rawClear: minSide });
        }
      }
      for (let k = 0; k < chunks.length; k++) {
        const c = chunks[k];
        let env = c.rawClear;
        for (let d = -2; d <= 2; d++) {
          const j = k + d;
          if (j < 0 || j >= chunks.length || d === 0) continue;
          const nb = chunks[j];
          if (nb.ux * c.ux + nb.uz * c.uz > 0.85 && nb.rawClear < env) env = nb.rawClear;
        }
        const effHalf = env >= probeMax ? half : Math.max(2.2, Math.min(half, env - 1.45));
        segs.push(c.ax, c.az, c.bx, c.bz, effHalf, kind);
      }
    } else {
      const skipSanjoRandenBallast = kind === 2;
      for (let i = 0; i < p.length - 2; i += 2) {
        if (p[i] === p[i + 2] && p[i + 1] === p[i + 3]) continue;
        if (skipSanjoRandenBallast) {
          const rmx = 0.5 * (p[i] + p[i + 2]);
          const rmz = 0.5 * (p[i + 1] + p[i + 3]);
          // Sanjo-dori Randen shared-road tramway (`嵐電 併用軌道`): inlaid street rails on asphalt, not gravel ballast
          if (rmx >= -3710 && rmx <= -2528 && rmz >= -544 && rmz <= -506) continue;
        }
        segs.push(p[i], p[i + 1], p[i + 2], p[i + 3], half, kind);
      }
    }
  }
  const count = segs.length / 6;
  const data = new Float32Array(segs);

  // one unit quad, stretched over each segment by the vertex shader
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  const inst = new THREE.InstancedInterleavedBuffer(data, 6);
  geo.setAttribute('iSeg', new THREE.InterleavedBufferAttribute(inst, 4, 0));
  geo.setAttribute('iHalf', new THREE.InterleavedBufferAttribute(inst, 1, 4));
  geo.setAttribute('iKind', new THREE.InterleavedBufferAttribute(inst, 1, 5));
  geo.instanceCount = count;

  // Reuse one ShaderMaterial per renderer so disposing temporary passes never evicts the
  // compiled program from Three's cache and forces a synchronous re-link on regional entry.
  const material = getRoadFieldMaterial(renderer);
  material.uniforms.uBox.value.set(minX, minZ, maxX, maxZ);
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(mesh);
  const camera = new THREE.Camera();

  // Keep the original metres per texel when extending south. Short texture-array
  // pages fit a 2048/4096 limit without shrinking the Kyoto streets or adding a sampler.
  const rows=resident?Math.ceil(size*(maxZ-minZ)/(BUILDINGS_BOX[3]-BUILDINGS_BOX[1])):size;
  const pages=resident?Math.ceil(rows/renderer.capabilities.maxTextureSize):1;
  const pad=pages>1?4:0;
  const pageRows=Math.ceil(rows/pages);
  const options = {
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: true,
    depthBuffer: false,
  } as const;
  const target=resident?new THREE.WebGLArrayRenderTarget(size,pageRows+2*pad,pages,options):
    new THREE.WebGLRenderTarget(size,size,options);
  target.texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const prevTarget = renderer.getRenderTarget();
  const prevColor = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  const prevAuto = renderer.autoClear;
  const prevTone = renderer.toneMapping;
  try {
    renderer.setClearColor(0xffffff, 1);
    renderer.autoClear = true;
    renderer.toneMapping = THREE.NoToneMapping;
    const pageSpan=(maxZ-minZ)/pages,margin=pad*pageSpan/pageRows;
    for(let i=0;i<pages;i++){
      material.uniforms.uBox.value.set(minX,minZ+i*pageSpan-margin,maxX,minZ+(i+1)*pageSpan+margin);
      renderer.setRenderTarget(target,i);
      renderer.render(scene,camera);
    }
  } catch (error) {
    target.dispose();
    throw error;
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevColor, prevAlpha);
    renderer.autoClear = prevAuto;
    renderer.toneMapping = prevTone;
    geo.dispose();
  }
  return { texture: target.texture, segments: count, dispose:()=>target.dispose() };
}

/** GLSL to read the field: declares uRoads / uRoadBox and roadAt(). */
export const ROAD_GLSL = /* glsl */ `
uniform highp sampler2DArray uRoads;
uniform vec4 uRoadBox;
uniform float uRoadsOn;
uniform sampler2D uRegionRoads;
uniform vec4 uRegionRoadBox;
uniform float uRegionRoadsOn;

struct Road { float edge; float avenue; float centre; float rail; };

Road roadAt(vec2 p){
  vec2 uv = (p - uRoadBox.xy) / (uRoadBox.zw - uRoadBox.xy);
  // sample first, then decide: a texture read inside a branch would have no well-defined mip level
  ivec3 grid=textureSize(uRoads,0);
  float pages=float(grid.z),page=clamp(floor(uv.y*pages),0.,pages-1.);
  float interior=grid.z>1?1.-8./float(grid.y):1.;
  vec2 st=vec2(uv.x,.5+(.5-(uv.y*pages-page))*interior);
  vec2 scale=vec2(1.,-pages*interior);
  vec4 f=textureGrad(uRoads,vec3(st,page),dFdx(uv)*scale,dFdy(uv)*scale);
  if (uRoadsOn < .5 || uv.x <= 0. || uv.x >= 1. || uv.y <= 0. || uv.y >= 1.) f = vec4(1.);
  vec2 ru=(p-uRegionRoadBox.xy)/(uRegionRoadBox.zw-uRegionRoadBox.xy);
  vec2 rdx=dFdx(ru)*vec2(1.,-1.), rdy=dFdy(ru)*vec2(1.,-1.);
  if(uRegionRoadsOn>.5){
    vec4 rf=textureGrad(uRegionRoads,vec2(ru.x,1.-ru.y),rdx,rdy);
    if(ru.x>0.&&ru.x<1.&&ru.y>0.&&ru.y<1.)f=min(f,rf);
  }
  Road r;
  r.edge = f.r * ${SPAN}. - ${NEAR}.;
  r.avenue = f.g * ${SPAN}. - ${NEAR}.;
  r.centre = f.b * ${CENTRE_SPAN}.;
  r.rail = f.a * ${SPAN}. - ${NEAR}.;
  return r;
}
`;
