import * as THREE from 'three';
import { freezeStaticObject } from './static-scene';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl';
import type { Heightfield } from './heightfield';
import type { Box } from './geo';
import { rng } from './util';
import {
  chunkBounds,
  forestFineStep,
  forestLevels,
  woodland,
  seasonalWoodland,
  type ForestLevel,
} from './forest-layout';
import { fillTreeProfile, standDensity, type TreeProfile } from './tree-profile';
import { SHADOW_LAYER } from './shadow';
import { cherryPick, cherryShare } from './cherry-groves';
import { hasFrameBudget, yieldFrameWork } from './task-yield';
import { releaseAttributeOnUpload } from './geometry-memory.ts';

const RAD = Math.PI / 180;
const BYTES_PER_INSTANCE = 24; // 12 (iPos f32x3) + 4 (iSize u16x2) + 8 (iTint u8x4 + iShape u8x4)
const EMPTY_CHUNK_BYTES = 64;
const INV_128 = 1 / 128;
const INV_64 = 1 / 64;
const SHADOW_MARGIN = 180;

// Stand-level conifer radius widens toward broadleaf footprint because each far
// instance represents an entire grove rather than a single narrow cedar trunk.
const CEDAR_BASE_RADIUS = [2.6, 2.6, 3.2, 3.8, 4.0, 4.1, 4.2] as const;
const LEVEL_HEIGHT_SCALE = [1, 1, 1.06, 1.16, 1.28, 1.42, 1.55] as const;

function chunkKey(level: number, cx: number, cz: number): string {
  return `${level}:${cx}:${cz}`;
}

function boxDistNear(x: number, z: number, b: Box): number {
  const dx = x < b[0] ? b[0] - x : x > b[2] ? x - b[2] : 0;
  const dz = z < b[1] ? b[1] - z : z > b[3] ? z - b[3] : 0;
  return Math.hypot(dx, dz);
}

function boxDistFar(x: number, z: number, b: Box): number {
  const dx = Math.max(Math.abs(x - b[0]), Math.abs(x - b[2]));
  const dz = Math.max(Math.abs(z - b[1]), Math.abs(z - b[3]));
  return Math.hypot(dx, dz);
}

function boxesOverlap(a: Box, b: Box, pad = 0): boolean {
  return a[0] < b[2] + pad && a[2] > b[0] - pad && a[1] < b[3] + pad && a[3] > b[1] - pad;
}

function clampU16(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 65535 : Math.round(v * 65535);
}

function clampU8(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
}

function hashCell(x: number, z: number, salt: number): number {
  let n = Math.imul(x, 0x1f1f1f1f) ^ Math.imul(z, 0x6c8e9cf5) ^ salt;
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return (n ^ (n >>> 16)) >>> 0;
}

interface ChunkRecord {
  key: string;
  level: number;
  cx: number;
  cz: number;
  box: Box;
  meshes: THREE.Mesh[];
  count: number;
  bytes: number;
  dirty: boolean;
  active: boolean;
  childMask: number;
  fadeMat?: THREE.ShaderMaterial;
  fadeTimer?: ReturnType<typeof setTimeout>;
}

interface WantedChunk {
  key: string;
  level: number;
  cx: number;
  cz: number;
  box: Box;
  priority: number;
}

export type ForestPhotoSource =
  | { photo: HTMLImageElement | ImageBitmap; box: Box; uv?: Box }
  | { pixels: Uint8Array | Uint8ClampedArray; width: number; height: number; box: Box };

/** Ground photographs tint the crowns. World-anchored chunks stream nearest/visible first. */
export function createForest(
  env: Env,
  hf: Pick<Heightfield, 'height' | 'bounds'> & Partial<Pick<Heightfield, 'normal'>>,
  quality: number,
  photos: ForestPhotoSource[],
  coverage: (x: number, z: number) => number,
  excluded: (x: number, z: number) => boolean = () => false,
  extra: { x: number; y: number; z: number; cherry?: boolean }[] = [],
  photoFallback = false,
  evergreenAt?: (x: number, z: number) => number | null,
  onCommit?: (shadowTouched: boolean) => void,
) {
  const levels = forestLevels(quality);
  const fine = forestFineStep(quality);
  let maxCacheBytes = quality >= 0.95 ? 24 * 1024 * 1024 : quality > 0.75 ? 12 * 1024 * 1024 : 8 * 1024 * 1024;

  let coverageFn = coverage;
  let evergreenFn = evergreenAt;
  let photoFallbackFlag = photoFallback;

  const makePhotoSampler = (entry: ForestPhotoSource) => {
    const { box: photoBox } = entry;
    const invW = 1 / (photoBox[2] - photoBox[0]);
    const invH = 1 / (photoBox[3] - photoBox[1]);
    if ('pixels' in entry) {
      return { px: entry.pixels, W: entry.width, H: entry.height, x0: photoBox[0], z0: photoBox[1], invW, invH };
    }
    const { photo, uv = [0, 0, 1, 1] } = entry;
    const sw = Math.round((uv[2] - uv[0]) * photo.width);
    const sh = Math.round((uv[3] - uv[1]) * photo.height);
    // Ground colour only blends 20% into tree crown tint when tree-cover.bin supplies the mask.
    const W = Math.min(photoFallbackFlag ? (quality > 0.75 ? 1024 : 512) : 512, sw);
    const H = Math.round((sh * W) / sw);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    g.drawImage(photo, uv[0] * photo.width, (1 - uv[3]) * photo.height, sw, sh, 0, 0, W, H);
    const px = g.getImageData(0, 0, W, H).data;
    return { px, W, H, x0: photoBox[0], z0: photoBox[1], invW, invH };
  };
  const samplers = photos.map(makePhotoSampler);

  const sampleRgb = new Float32Array(3);
  const sampleInto = (x: number, z: number): boolean => {
    for (let i = 0; i < samplers.length; i++) {
      const s = samplers[i];
      const u = (x - s.x0) * s.invW;
      const v = (z - s.z0) * s.invH;
      if (u < 0 || v < 0 || u >= 1 || v >= 1) continue;
      const o = (Math.floor(v * s.H) * s.W + Math.floor(u * s.W)) * 4;
      sampleRgb[0] = s.px[o] / 255;
      sampleRgb[1] = s.px[o + 1] / 255;
      sampleRgb[2] = s.px[o + 2] / 255;
      return true;
    }
    return false;
  };

  const slopeNormal = { x: 0, y: 1, z: 0 };
  const hasNormal = typeof hf.normal === 'function';
  const fallbackRgb = [0, 0, 0];
  const density = (x: number, z: number): number => {
    const mapped = coverageFn(x, z);
    if (mapped || !photoFallbackFlag) return mapped;
    if (!sampleInto(x, z)) return 0;
    fallbackRgb[0] = sampleRgb[0];
    fallbackRgb[1] = sampleRgb[1];
    fallbackRgb[2] = sampleRgb[2];
    const ny = hasNormal ? hf.normal!(x, z, 10, slopeNormal).y : 1;
    return woodland(fallbackRgb) || seasonalWoodland(fallbackRgb, ny) ? 0.75 : 0;
  };
  const contains = (x: number, z: number) => density(x, z) > 0.25 && !excluded(x, z);

  // Keep the stepped silhouette through the middle distance. Beyond ~3 km use
  // open-bottom multi-peak clumps so distant forests cover slopes at a fraction
  // of the triangle count without flat slab silhouettes.
  const noBottom = (_b: Block, n: [number, number, number]) => n[1] < 0;
  const closeCrown = voxelCrown();
  const midCrown = blocksGeometry([
    { c: [0, 0.56, 0], s: [0.9, 0.48, 0.88], shade: 0.4, bark: 0 },
    { c: [0.15, 0.85, 0.08], s: [0.58, 0.32, 0.56], shade: 0.7, bark: 0 },
  ], noBottom);
  const standCrown = blocksGeometry([
    { c: [-0.2, 0.56, 0.08], s: [0.8, 0.58, 0.84], shade: 0.42, bark: 0 },
    { c: [0.24, 0.72, -0.1], s: [0.68, 0.54, 0.72], shade: 0.68, bark: 0 },
  ], noBottom);
  const standCedar = peaksGeometry([
    { cx: -0.24, cz: 0.14, baseY: 0.14, topY: 0.96, rx: 0.44, rz: 0.44, shade: 0.38 },
    { cx: 0.26, cz: 0.08, baseY: 0.16, topY: 1.06, rx: 0.46, rz: 0.46, shade: 0.62 },
    { cx: 0.02, cz: -0.24, baseY: 0.14, topY: 0.9, rx: 0.42, rz: 0.42, shade: 0.5 },
  ]);
  const clumpCrown = peaksGeometry([
    { cx: -0.22, cz: 0.1, baseY: 0.15, topY: 0.96, rx: 0.56, rz: 0.56, shade: 0.42 },
    { cx: 0.24, cz: -0.12, baseY: 0.18, topY: 1.06, rx: 0.5, rz: 0.5, shade: 0.68 },
  ]);
  const clumpCedar = peaksGeometry([
    { cx: -0.22, cz: 0.12, baseY: 0.1, topY: 1.04, rx: 0.52, rz: 0.52, shade: 0.38 },
    { cx: 0.24, cz: -0.1, baseY: 0.12, topY: 1.14, rx: 0.46, rz: 0.46, shade: 0.66 },
  ]);
  const farCrown = peaksGeometry([
    { cx: -0.24, cz: 0.1, baseY: 0.08, topY: 0.92, rx: 0.58, rz: 0.58, shade: 0.44 },
    { cx: 0.24, cz: -0.1, baseY: 0.1, topY: 1.05, rx: 0.52, rz: 0.52, shade: 0.66 },
  ]);
  const horizonCrown = peaksGeometry([
    { cx: 0, cz: 0, baseY: 0.05, topY: 0.94, rx: 0.68, rz: 0.68, shade: 0.52 },
  ]);
  const closeCedar = voxelCedar(5, noBottom);
  const midCedar = voxelCedar(2, noBottom);
  const crownLods = [closeCrown, midCrown, standCrown, clumpCrown, farCrown, horizonCrown];
  const cedarLods = [closeCedar, midCedar, standCedar, clumpCedar, farCrown, horizonCrown];

  const vertexPreamble = /* glsl */ `
      attribute vec3 iPos;
      attribute vec2 iSize;
      attribute vec4 iTint;
      attribute vec4 iShape;
      attribute float aBark;
      attribute float aVox;
      uniform float uTime;
      uniform vec2 uForestEye;
      uniform float uInnerSq;
      uniform float uOuterSq;
      uniform float uFallbackInnerSq;
      uniform float uChunkSize;
      uniform vec4 uChildReady;
      float forestHash12(vec2 p){
        vec3 p3 = fract(vec3(p.xyx) * .1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
      }
      bool treeVisible(vec2 xz){
        vec2 dEye = xz - uForestEye;
        float distSq = dot(dEye, dEye);
        float tr = .9 + .2 * forestHash12(xz);
        float trSq = tr * tr;
        float effInnerSq = uInnerSq;
        if (uChunkSize > 0.) {
          vec2 q = clamp(floor(mod(xz, uChunkSize) / (uChunkSize * .5)), 0., 1.);
          float ready = q.y < .5
            ? (q.x < .5 ? uChildReady.x : uChildReady.y)
            : (q.x < .5 ? uChildReady.z : uChildReady.w);
          effInnerSq = mix(uFallbackInnerSq, uInnerSq, ready);
        }
        return distSq >= effInnerSq * trSq && distSq < uOuterSq * trSq;
      }
  `;

  const vertexShader = /* glsl */ `
      ${vertexPreamble}
      uniform float uSpring;
      uniform float uSummer;
      uniform float uAutumn;
      uniform float uSnow;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vCrownDir;
      varying vec3 vTint;
      varying float vUp;
      varying float vBark;
      varying float vVox;
      varying float vDeciduous;
      void main(){
        if (!treeVisible(iPos.xz)) {
          gl_Position = vec4(2., 2., 2., 1.);
          return;
        }
        float foliage = 1. - aBark;
        vBark = aBark;
        vVox = aVox;
        vec2 size = iSize * vec2(128., 64.);
        float aspect = iShape.x + .5;
        float lean = (iShape.y - .5) * .5;
        float crown = iShape.z + .5;
        float deciduous = iShape.w;
        float blossom = iTint.a;
        vec3 scale = vec3(size.x * 2. * aspect, size.y, size.x * 2. / aspect);
        vec3 p = position * scale;
        float upper = max(position.y - .4, 0.);
        p.y += upper * size.y * (crown - 1.) * foliage;
        p.x += upper * size.x * 2. * lean * foliage;
        float a = fract(sin(dot(iPos.xz, vec2(12.9898, 78.233))) * 43758.5453) * 6.283;
        float ca = cos(a), sa = sin(a);
        p.xz = mat2(ca, sa, -sa, ca) * p.xz;
        vec3 wp = iPos + p;
        // a breath of wind in the canopy
        wp.x += sin(uTime * 1.3 + iPos.x * .05) * .12 * position.y;
        vWorld = wp;
        vec3 n = normal / scale;
        if (position.y > .4) {
          n.y /= mix(1., crown, foliage);
          n.y -= n.x * size.x * 2. * lean / (size.y * mix(1., crown, foliage)) * foliage;
        }
        n.xz = mat2(ca, sa, -sa, ca) * n.xz;
        vNormal = normalize(normalize(n) + vec3(0., .15, 0.));
        vec3 crownRaw = vec3(position.x, (position.y - .50) * .85, position.z);
        float crownLen = length(crownRaw);
        vec3 crownDir = crownLen > 1e-4 ? crownRaw / crownLen : vec3(0., 1., 0.);
        crownDir.xz = mat2(ca, sa, -sa, ca) * crownDir.xz;
        vCrownDir = crownDir;
        float leafPhase = fract(sin(dot(iPos.xz, vec2(.13, .17))) * 347.7);
        vec3 leaves = mix(iTint.rgb, mix(vec3(.56, .105, .032), vec3(.72, .42, .065), leafPhase), uAutumn * deciduous * (.45 + .55 * leafPhase));
        leaves = mix(leaves, leaves * vec3(1.03, .98, .92), uAutumn * (1. - deciduous) * .25);
        // Gentle sRGB shift before fragment gamma decode gives lush midsummer emerald without neon clipping.
        leaves = mix(leaves, leaves * vec3(.86, 1.12, .84) + vec3(0., .012, .004), uSummer * (.52 + .48 * deciduous));
        vec3 bareTwig = mix(vec3(.23, .19, .16), vec3(.31, .26, .22), leafPhase);
        leaves = mix(leaves, mix(leaves * vec3(.86, .96, .92), bareTwig, deciduous), uSnow);
        leaves = mix(leaves, vec3(.85, .62, .69), uSpring * blossom);
        vTint = mix(leaves, vec3(.22, .15, .09), aBark);
        vDeciduous = deciduous;
        vUp = position.y;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.);
      }
    `;

  const fragmentShader = /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${SURFACE_WEATHER_GLSL}
      uniform float uFadeStart;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vCrownDir;
      varying vec3 vTint;
      varying float vUp;
      varying float vBark;
      varying float vVox;
      varying float vDeciduous;
      float forestBayer4(vec2 p){
        vec2 q = mod(floor(p), 4.0);
        int idx = int(q.y) * 4 + int(q.x);
        float m = 0.0;
        if (idx == 1) m = 8.0; else if (idx == 2) m = 2.0; else if (idx == 3) m = 10.0;
        else if (idx == 4) m = 12.0; else if (idx == 5) m = 4.0; else if (idx == 6) m = 14.0; else if (idx == 7) m = 6.0;
        else if (idx == 8) m = 3.0; else if (idx == 9) m = 11.0; else if (idx == 10) m = 1.0; else if (idx == 11) m = 9.0;
        else if (idx == 12) m = 15.0; else if (idx == 13) m = 7.0; else if (idx == 14) m = 13.0; else if (idx == 15) m = 5.0;
        return (m + 0.5) / 16.0;
      }
      void main(){
        if (uFadeStart >= 0.) {
          float fade = clamp((uTime - uFadeStart) / .45, 0., 1.);
          if (fade < .999 && forestBayer4(gl_FragCoord.xy) > fade) discard;
        }
        vec3 n = normalize(vNormal);
        float fp = max(length(dFdx(vWorld)), length(dFdy(vWorld)));
        // Organic domed canopy normal + 2-octave Nyquist-guarded leaf-clump perturbation on ALL foliage (including vVox > 0)
        if (vBark < .5 && vVox > 0.) {
          vec3 crownN = length(vCrownDir) > 1e-4 ? normalize(vCrownDir) : n;
          vec3 baseN = mix(n, crownN, .72);
          n = dot(baseN, baseN) > 1e-4 ? normalize(baseN) : crownN;
        }
        float k = (1. - smoothstep(.25, .65, fp * 1.1)) * (1. - vBark);
        float k2 = (1. - smoothstep(.10, .35, fp * 1.8)) * (1. - vBark);
        float c1 = .5;
        float c2 = .5;
        if (k > 0.) {
          // only near crowns pay for the clumps; nothing below takes derivatives
          c1 = vnoise(vWorld.xz * 1.35 + vWorld.y * .95);
          c2 = vnoise(vWorld.zy * 1.35 - vWorld.x * .95 + 5.3);
          float f1 = k2 > 0. ? vnoise(vWorld.zy * 3.8 - vWorld.x * 3.2 + 11.1) : .5;
          float f2 = k2 > 0. ? vnoise(vWorld.xz * 3.8 + vWorld.y * 3.2 + 17.7) : .5;
          vec3 clumpN = vec3(
            (c1 - .5) * .95 * k + (f1 - .5) * .38 * k2,
            ((c1 + c2) * .5 - .5) * .36 * k + (f2 - .5) * .18 * k2,
            (c2 - .5) * .95 * k + (f2 - .5) * .38 * k2
          );
          vec3 nClump = n + clumpN * .85;
          n = dot(nClump, nClump) > 1e-4 ? normalize(nClump) : n;
        }
        float sh = sunShadow(vWorld, n);
        // photo-based tint as albedo; dappled canopy pockets + warm sunlit tips soften block contrast
        vec3 alb = pow(max(vTint, vec3(1e-4)), vec3(2.2)) * 1.05;
        float leafDensity = mix(.5, c1 * .65 + c2 * .35, k);
        float occ = mix(.50, 1.04, smoothstep(.15, 1., vUp)) * mix(1., .70 + .46 * leafDensity, k);
        alb *= mix(occ, .8, vBark);
        if (vBark < .5) {
          vec3 tipTint = mix(vec3(.88, .98, .92), vec3(1.09, 1.05, .85), smoothstep(.35, .88, leafDensity * .58 + vUp * .52));
          alb *= tipTint;
        }
        if (vVox > 0.) alb *= .90 + .22 * vVox;
        if (uSnow > .001 && vBark < .5) {
          float coniferDark = (1. - vDeciduous) * uSnow;
          alb = mix(alb, alb * vec3(.78, .92, .88), coniferDark * .45);
        }
        vec3 dryAlb = alb;
        float treeSnowCov = uSnow > .001 && uSnowLatScale > .001 ? snowCoverAt(n, vWorld, 0.) : 0.;
        if (treeSnowCov > .001 && vBark < .5) {
          // Conifers and sloped distant crowns shed snow on side faces so winter mountains
          // keep dark evergreen needles and grey twigs instead of turning into bright white mounds.
          float steepShed = (1. - smoothstep(.70, .95, n.y)) * mix(.45, .74, 1. - vDeciduous) * uSnow;
          treeSnowCov *= (1. - steepShed);
        }
        vec3 surfAlb = treeSnowCov > .01 ? snowMixAlbedo(alb, vWorld, treeSnowCov) : alb;
        vec3 col = shade(surfAlb, n, vWorld, sh);
        if (uWetness > .004) col = applySurfaceRainWeather(col, dryAlb, n, vWorld, sh, treeSnowCov);
        // sunlight through the leaves + golden-hour grazing rim translucency
        vec3 viewDelta = vWorld - cameraPosition;
        vec3 v = viewDelta / max(length(viewDelta), 1e-4);
        float backDot = max(dot(v, uSunDir), 0.);
        float back = (backDot > 1e-4 ? pow(max(backDot, 1e-4), 3.5) : 0.) * (1. - vBark);
        float goldenSun = smoothstep(-.03, .08, uSunDir.y) * (1. - smoothstep(.18, .55, uSunDir.y));
        float rimBase = max(1.0 - abs(dot(-v, n)), 0.0);
        float rim = (rimBase > 1e-4 ? pow(max(rimBase, 1e-4), 2.5) : 0.) * (1. - vBark) * smoothstep(.22, .95, vUp);
        vec3 sssTint = mix(vec3(.92, 1.20, .42), vec3(1.22, 1.04, .36), goldenSun);
        float sssVis = (.28 + .72 * sh) * (.55 + .35 * uSummer + .22 * goldenSun) * (1. - uSnow * .85 * vDeciduous);
        col += uSunLight * alb * sssTint * (back * .72 + rim * (.18 + .24 * goldenSun) * (.32 + .68 * backDot)) * sssVis * (1. - uCity * .85);
        // Soft highlight shoulder (caps asymptotically at 1.04 < 1.05 daytime bloom threshold, matching voxel-trees.ts)
        if (vBark < .5) {
          float fLuma = dot(col, vec3(.2126, .7152, .0722));
          if (fLuma > .92) {
            float softF = .92 + (.12 * (fLuma - .92)) / (.12 + (fLuma - .92));
            col *= softF / max(fLuma, 1e-4);
          }
        }
        gl_FragColor = vec4(applyValleyMist(applyHaze(col, vec3(0.), vWorld), vWorld), 1.);
      }
    `;

  const depthVertexShader = /* glsl */ `
      ${vertexPreamble}
      void main(){
        if (!treeVisible(iPos.xz)) {
          gl_Position = vec4(2., 2., 2., 1.);
          return;
        }
        float foliage = 1. - aBark;
        vec2 size = iSize * vec2(128., 64.);
        float aspect = iShape.x + .5;
        float lean = (iShape.y - .5) * .5;
        float crown = iShape.z + .5;
        vec3 scale = vec3(size.x * 2. * aspect, size.y, size.x * 2. / aspect);
        vec3 p = position * scale;
        float upper = max(position.y - .4, 0.);
        p.y += upper * size.y * (crown - 1.) * foliage;
        p.x += upper * size.x * 2. * lean * foliage;
        float a = fract(sin(dot(iPos.xz, vec2(12.9898, 78.233))) * 43758.5453) * 6.283;
        float ca = cos(a), sa = sin(a);
        p.xz = mat2(ca, sa, -sa, ca) * p.xz;
        vec3 wp = iPos + p;
        wp.x += sin(uTime * 1.3 + iPos.x * .05) * .12 * position.y;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.);
      }
    `;

  const depthFragmentShader = /* glsl */ `
      #include <packing>
      void main(){ gl_FragColor = packDepthToRGBA(gl_FragCoord.z); }
    `;

  const uForestEye = { value: new THREE.Vector2(0, 0) };
  const colorMaterials = new Map<number, THREE.ShaderMaterial>();
  const depthMaterials = new Map<number, THREE.ShaderMaterial>();

  const makeLevelUniforms = (level: number, mask: number) => {
    if (level < 0) {
      return {
        ...env,
        uForestEye,
        uFadeStart: { value: -10 },
        uInnerSq: { value: 0 },
        uOuterSq: { value: 1e14 },
        uFallbackInnerSq: { value: 0 },
        uChunkSize: { value: 0 },
        uChildReady: { value: new THREE.Vector4(1, 1, 1, 1) },
      };
    }
    const lv = levels[level];
    return {
      ...env,
      uForestEye,
      uFadeStart: { value: -10 },
      uInnerSq: { value: lv.inner * lv.inner },
      uOuterSq: { value: lv.outer * lv.outer },
      uFallbackInnerSq: { value: lv.fallbackInner * lv.fallbackInner },
      uChunkSize: { value: level === 0 ? 0 : lv.chunkSize },
      uChildReady: {
        value: new THREE.Vector4(
          mask & 1 ? 1 : 0,
          mask & 2 ? 1 : 0,
          mask & 4 ? 1 : 0,
          mask & 8 ? 1 : 0,
        ),
      },
    };
  };

  const getColorMaterial = (level: number, mask: number): THREE.ShaderMaterial => {
    const k = level < 0 ? -1 : level * 16 + mask;
    let m = colorMaterials.get(k);
    if (!m) {
      m = new THREE.ShaderMaterial({
        uniforms: makeLevelUniforms(level, mask),
        vertexShader,
        fragmentShader,
      });
      m.customProgramCacheKey = () => 'forest-tree-color';
      colorMaterials.set(k, m);
    }
    return m;
  };

  const getDepthMaterial = (level: number, mask: number): THREE.ShaderMaterial => {
    const k = level < 0 ? -1 : level * 16 + mask;
    let m = depthMaterials.get(k);
    if (!m) {
      m = new THREE.ShaderMaterial({
        uniforms: makeLevelUniforms(level, mask),
        vertexShader: depthVertexShader,
        fragmentShader: depthFragmentShader,
      });
      m.customProgramCacheKey = () => 'forest-tree-depth';
      depthMaterials.set(k, m);
    }
    return m;
  };

  const group = freezeStaticObject(new THREE.Group());
  let shadowBox: Box | null = null;
  const applyShadowLayer = (mesh: THREE.Mesh, box: Box) => {
    if (!shadowBox || boxesOverlap(box, shadowBox, SHADOW_MARGIN)) {
      mesh.layers.enable(SHADOW_LAYER);
      return true;
    }
    mesh.layers.disable(SHADOW_LAYER);
    return false;
  };

  // Scratch buffers for building one chunk at a time without per-tree heap allocations.
  const MAX_CHUNK_CELLS = 36 * 36;
  const scratchPos = [new Float32Array(MAX_CHUNK_CELLS * 3), new Float32Array(MAX_CHUNK_CELLS * 3)];
  const scratchSize = [new Uint16Array(MAX_CHUNK_CELLS * 2), new Uint16Array(MAX_CHUNK_CELLS * 2)];
  const scratchMeta = [new Uint8Array(MAX_CHUNK_CELLS * 8), new Uint8Array(MAX_CHUNK_CELLS * 8)];
  const scratchBounds = [new THREE.Box3(), new THREE.Box3()];
  const scratchCount = [0, 0];
  const scratchProfile: TreeProfile = {
    cedar: false,
    deciduous: 0,
    width: 1,
    height: 1,
    aspect: 1,
    lean: 0,
    crown: 1,
    tint: [0.2, 0.3, 0.15],
  };

  const resetScratch = () => {
    scratchCount[0] = 0;
    scratchCount[1] = 0;
    scratchBounds[0].makeEmpty();
    scratchBounds[1].makeEmpty();
  };

  const pushInstance = (
    lane: number,
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    tr: number,
    tg: number,
    tb: number,
    aspect: number,
    lean: number,
    crown: number,
    deciduous: number,
    blossom: number,
  ) => {
    const idx = scratchCount[lane]++;
    const p = scratchPos[lane];
    const p3 = idx * 3;
    p[p3] = x;
    p[p3 + 1] = y;
    p[p3 + 2] = z;

    const s = scratchSize[lane];
    const s2 = idx * 2;
    s[s2] = clampU16(radius * INV_128);
    s[s2 + 1] = clampU16(height * INV_64);

    const m = scratchMeta[lane];
    const m8 = idx * 8;
    m[m8] = clampU8(tr);
    m[m8 + 1] = clampU8(tg);
    m[m8 + 2] = clampU8(tb);
    m[m8 + 3] = clampU8(blossom);
    m[m8 + 4] = clampU8(aspect - 0.5);
    m[m8 + 5] = clampU8(lean * 2 + 0.5);
    m[m8 + 6] = clampU8(crown - 0.5);
    m[m8 + 7] = clampU8(deciduous);

    const bounds = scratchBounds[lane];
    const extent = radius * 1.9;
    const min = bounds.min, max = bounds.max;
    if (x - extent < min.x) min.x = x - extent;
    if (y < min.y) min.y = y;
    if (z - extent < min.z) min.z = z - extent;
    if (x + extent > max.x) max.x = x + extent;
    if (y + height * 1.6 > max.y) max.y = y + height * 1.6;
    if (z + extent > max.z) max.z = z + extent;
  };

  const buildMeshFromBuffers = (
    shape: THREE.BufferGeometry,
    pos: Float32Array,
    size: Uint16Array,
    meta: Uint8Array,
    instanceCount: number,
    bounds: THREE.Box3,
    level: number,
    mask: number,
  ): THREE.Mesh => {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setIndex(shape.index);
    geo.setAttribute('position', shape.getAttribute('position'));
    geo.setAttribute('normal', shape.getAttribute('normal'));
    geo.setAttribute('aBark', shape.getAttribute('aBark'));
    geo.setAttribute('aVox', shape.getAttribute('aVox'));
    const iPos = new THREE.InstancedBufferAttribute(pos, 3);
    const iSize = new THREE.InstancedBufferAttribute(size, 2, true);
    const metaBuf = new THREE.InstancedInterleavedBuffer(meta, 8);
    const iTint = new THREE.InterleavedBufferAttribute(metaBuf, 4, 0, true);
    const iShape = new THREE.InterleavedBufferAttribute(metaBuf, 4, 4, true);
    releaseAttributeOnUpload(iPos);
    releaseAttributeOnUpload(iSize);
    releaseAttributeOnUpload(iTint);
    geo.setAttribute('iPos', iPos);
    geo.setAttribute('iSize', iSize);
    geo.setAttribute('iTint', iTint);
    geo.setAttribute('iShape', iShape);
    geo.instanceCount = instanceCount;
    geo.boundingBox = bounds;
    geo.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
    const mesh = new THREE.Mesh(geo, getColorMaterial(level, mask));
    mesh.userData.depthMaterial = getDepthMaterial(level, mask);
    return mesh;
  };

  // Build static campus/cherry extra trees once; they never depend on eye or exclusions.
  const extraMeshes: { mesh: THREE.Mesh; box: Box }[] = [];
  let extraCount = 0;
  if (extra.length > 0) {
    const r = rng(4242);
    const tileW = 192;
    const buckets = new Map<string, { pos: number[]; size: number[]; meta: number[]; bounds: THREE.Box3; count: number }>();
    for (let i = 0; i < extra.length; i++) {
      const t = extra[i];
      const s = 0.7 + r() * 0.35;
      fillTreeProfile(t.x, t.z, undefined, undefined, undefined, null, scratchProfile);
      const radius = 3.4 * s;
      const height = 9 * s;
      const key = `${Math.floor(t.x / tileW)},${Math.floor(t.z / tileW)}`;
      let b = buckets.get(key);
      if (!b) {
        b = { pos: [], size: [], meta: [], bounds: new THREE.Box3(), count: 0 };
        buckets.set(key, b);
      }
      b.pos.push(t.x, t.y - 0.5, t.z);
      b.size.push(clampU16(radius * INV_128), clampU16(height * INV_64));
      b.meta.push(
        clampU8(0.2), clampU8(0.3), clampU8(0.15), clampU8(t.cherry ? 1 : 0),
        clampU8(scratchProfile.aspect - 0.5),
        clampU8(scratchProfile.lean * 2 + 0.5),
        clampU8(scratchProfile.crown - 0.5),
        clampU8(scratchProfile.deciduous),
      );
      const extent = radius * 1.9;
      b.bounds.min.x = Math.min(b.bounds.min.x, t.x - extent);
      b.bounds.min.y = Math.min(b.bounds.min.y, t.y - 0.5);
      b.bounds.min.z = Math.min(b.bounds.min.z, t.z - extent);
      b.bounds.max.x = Math.max(b.bounds.max.x, t.x + extent);
      b.bounds.max.y = Math.max(b.bounds.max.y, t.y - 0.5 + height * 1.6);
      b.bounds.max.z = Math.max(b.bounds.max.z, t.z + extent);
      b.count++;
    }
    for (const b of buckets.values()) {
      const mesh = buildMeshFromBuffers(
        closeCrown,
        new Float32Array(b.pos),
        new Uint16Array(b.size),
        new Uint8Array(b.meta),
        b.count,
        b.bounds,
        -1,
        15,
      );
      const box: Box = [b.bounds.min.x, b.bounds.min.z, b.bounds.max.x, b.bounds.max.z];
      applyShadowLayer(mesh, box);
      extraMeshes.push({ mesh, box });
      extraCount += b.count;
      group.add(freezeStaticObject(mesh));
    }
  }

  const populateCell = (x: number, z: number, seed: number, lv: ForestLevel) => {
    const cover = density(x, z);
    if (seed >= cover || seed >= cover * (0.55 + 0.45 * standDensity(x, z)) || excluded(x, z)) return;
    const y = hf.height(x, z);
    const evg = evergreenFn ? evergreenFn(x, z) : null;
    let ny = 1, nz = 0;
    // Slope/aspect are only consulted when mapped forest-biome data is absent.
    if (evg === null && hasNormal) {
      const sn = hf.normal!(x, z, 10, slopeNormal);
      ny = sn.y;
      nz = sn.z;
    }
    fillTreeProfile(x, z, y, ny, nz, evg, scratchProfile);
    const cedar = scratchProfile.cedar;
    const baseR = (cedar ? CEDAR_BASE_RADIUS[lv.level] : 4.2) * scratchProfile.width;
    let cluster = lv.spread;
    if (lv.lod >= 2) {
      // Large representative crowns are for stand interiors. Keep the scale of an
      // individual tree beside open water, fields or a narrow mountain clearing.
      const edge = baseR * cluster;
      if (
        density(x - edge, z) < 0.3 ||
        density(x + edge, z) < 0.3 ||
        density(x, z - edge) < 0.3 ||
        density(x, z + edge) < 0.3
      ) {
        cluster = 1;
      }
    }
    const pt = scratchProfile.tint;
    let tr: number, tg: number, tb: number;
    if (sampleInto(x, z)) {
      tr = pt[0] * 0.8 + Math.min(sampleRgb[0], 0.45) * 0.2;
      tg = pt[1] * 0.8 + Math.min(sampleRgb[1], 0.45) * 0.2;
      tb = pt[2] * 0.8 + Math.min(sampleRgb[2], 0.45) * 0.2;
    } else {
      tr = pt[0] * 0.8 + Math.min(pt[0], 0.45) * 0.2;
      tg = pt[1] * 0.8 + Math.min(pt[1], 0.45) * 0.2;
      tb = pt[2] * 0.8 + Math.min(pt[2], 0.45) * 0.2;
    }
    // A representative stand blends its blossom share; a single tree flowers or not.
    let blossom = 0;
    if (!cedar) {
      const share = lv.lod >= 4 ? 0.1 : cherryShare(x, z);
      blossom = lv.lod >= 2 ? share : cherryPick(x, z) < share ? 1 : 0;
    }
    const lane = lv.splitSpecies && cedar ? 1 : 0;
    pushInstance(
      lane,
      x,
      y - 0.5,
      z,
      baseR * cluster,
      (cedar ? 15 : 10.5) * scratchProfile.height * LEVEL_HEIGHT_SCALE[lv.level],
      tr,
      tg,
      tb,
      scratchProfile.aspect,
      scratchProfile.lean,
      scratchProfile.crown,
      scratchProfile.deciduous,
      blossom,
    );
  };

  const finalizeScratchChunk = (lv: ForestLevel, cx: number, cz: number, box: Box): ChunkRecord => {
    const meshes: THREE.Mesh[] = [];
    let total = 0;
    for (let lane = 0; lane < 2; lane++) {
      const n = scratchCount[lane];
      if (n === 0) continue;
      const shape = (lane === 1 ? cedarLods : crownLods)[lv.lod];
      const mesh = buildMeshFromBuffers(
        shape,
        scratchPos[lane].slice(0, n * 3),
        scratchSize[lane].slice(0, n * 2),
        scratchMeta[lane].slice(0, n * 8),
        n,
        scratchBounds[lane].clone(),
        lv.level,
        15,
      );
      meshes.push(mesh);
      total += n;
    }
    return {
      key: chunkKey(lv.level, cx, cz),
      level: lv.level,
      cx,
      cz,
      box,
      meshes,
      count: total,
      bytes: total > 0 ? total * BYTES_PER_INSTANCE : EMPTY_CHUNK_BYTES,
      dirty: false,
      active: false,
      childMask: 15,
    };
  };

  function buildChunkSync(lv: ForestLevel, cx: number, cz: number, box: Box, bounds: Box): ChunkRecord {
    resetScratch();
    const cellsPerSide = Math.round(lv.chunkSize / lv.step);
    const i0 = cx * cellsPerSide;
    const j0 = cz * cellsPerSide;
    const i1 = i0 + cellsPerSide;
    const j1 = j0 + cellsPerSide;
    const b0 = bounds[0], b1 = bounds[1], b2 = bounds[2], b3 = bounds[3];
    const treeDepth = lv.treeDepth;
    for (let i = i0; i < i1; i++) {
      for (let j = j0; j < j1; j++) {
        let ix = i, iz = j;
        for (let depth = treeDepth; depth > 0; depth--) {
          const child = hashCell(ix, iz, depth) & 3;
          ix = 2 * ix + (child & 1);
          iz = 2 * iz + (child >>> 1);
        }
        const jitter = hashCell(ix, iz, 41);
        const x = (ix + 0.1 + ((jitter & 65535) / 65536) * 0.8) * fine;
        const z = (iz + 0.1 + ((jitter >>> 16) / 65536) * 0.8) * fine;
        if (x < b0 || x >= b2 || z < b1 || z >= b3) continue;
        populateCell(x, z, hashCell(ix, iz, 173) / 4294967296, lv);
      }
    }
    return finalizeScratchChunk(lv, cx, cz, box);
  }

  // LRU cache of built chunks (insertion order = least recently used first).
  const cache = new Map<string, ChunkRecord>();
  let cachedBytes = 0;
  let count = extraCount;
  let activeChunks = new Map<string, ChunkRecord>();
  let wantedChunks = new Map<string, WantedChunk>();
  let buildQueue: WantedChunk[] = [];
  let planted: { eye: { x: number; z: number }; bearing: number } | undefined;
  let syncEye: { x: number; z: number } | undefined;
  let syncBearing = 0;

  let streamFadeEnabled = false;
  const clearFadeMaterial = (rec: ChunkRecord) => {
    if (rec.fadeTimer !== undefined) {
      clearTimeout(rec.fadeTimer);
      rec.fadeTimer = undefined;
    }
    if (rec.fadeMat) {
      rec.fadeMat.dispose();
      rec.fadeMat = undefined;
    }
  };

  const applyStreamFade = (rec: ChunkRecord) => {
    if (!streamFadeEnabled || rec.meshes.length === 0 || !env.uTime) return;
    clearFadeMaterial(rec);
    const baseMat = getColorMaterial(rec.level, rec.childMask);
    const fm = new THREE.ShaderMaterial({
      uniforms: { ...baseMat.uniforms, uFadeStart: { value: env.uTime.value } },
      vertexShader,
      fragmentShader,
    });
    fm.customProgramCacheKey = () => 'forest-tree-color';
    rec.fadeMat = fm;
    for (let i = 0; i < rec.meshes.length; i++) rec.meshes[i].material = fm;
    rec.fadeTimer = setTimeout(() => {
      rec.fadeTimer = undefined;
      if (rec.fadeMat !== fm) return;
      const shared = getColorMaterial(rec.level, rec.childMask);
      for (let i = 0; i < rec.meshes.length; i++) rec.meshes[i].material = shared;
      rec.fadeMat = undefined;
      fm.dispose();
    }, 550);
  };

  const disposeRecord = (rec: ChunkRecord) => {
    clearFadeMaterial(rec);
    for (let i = 0; i < rec.meshes.length; i++) {
      rec.meshes[i].geometry.dispose();
    }
  };

  const evictLru = () => {
    if (cachedBytes <= maxCacheBytes) return;
    for (const [key, rec] of cache) {
      if (cachedBytes <= maxCacheBytes) break;
      if (rec.active) continue;
      disposeRecord(rec);
      cachedBytes -= rec.bytes;
      cache.delete(key);
    }
  };

  const setRecordChildMask = (rec: ChunkRecord, mask: number) => {
    if (rec.childMask === mask) return;
    rec.childMask = mask;
    const mat = getColorMaterial(rec.level, mask);
    const dmat = getDepthMaterial(rec.level, mask);
    if (rec.fadeMat) {
      rec.fadeMat.uniforms.uChildReady = mat.uniforms.uChildReady;
    }
    for (let i = 0; i < rec.meshes.length; i++) {
      rec.meshes[i].material = rec.fadeMat ?? mat;
      rec.meshes[i].userData.depthMaterial = dmat;
    }
  };

  const computeChildMask = (rec: ChunkRecord): number => {
    if (rec.level === 0) return 15;
    let mask = 0;
    const childLevel = rec.level - 1;
    const baseCx = rec.cx * 2;
    const baseCz = rec.cz * 2;
    for (let qz = 0; qz < 2; qz++) {
      for (let qx = 0; qx < 2; qx++) {
        const cKey = chunkKey(childLevel, baseCx + qx, baseCz + qz);
        // A quadrant is ready once its finer child is cached OR when that child is outside the desired ring.
        if (cache.has(cKey) || !wantedChunks.has(cKey)) {
          mask |= 1 << (qz * 2 + qx);
        }
      }
    }
    return mask;
  };

  const removeActiveRecord = (rec: ChunkRecord) => {
    if (!rec.active) return;
    rec.active = false;
    for (let i = 0; i < rec.meshes.length; i++) group.remove(rec.meshes[i]);
    count -= rec.count;
    activeChunks.delete(rec.key);
  };

  const addActiveRecord = (rec: ChunkRecord): boolean => {
    let shadowTouched = false;
    if (!rec.active) {
      rec.active = true;
      for (let i = 0; i < rec.meshes.length; i++) {
        if (applyShadowLayer(rec.meshes[i], rec.box)) shadowTouched = true;
        group.add(freezeStaticObject(rec.meshes[i]));
      }
      count += rec.count;
      activeChunks.set(rec.key, rec);
    }
    // Touch in LRU order.
    cache.delete(rec.key);
    cache.set(rec.key, rec);
    return shadowTouched;
  };

  const syncActive = (eye: { x: number; z: number }, bearing: number) => {
    uForestEye.value.set(eye.x, eye.z);
    syncEye = { x: eye.x, z: eye.z };
    syncBearing = bearing;
    const bounds = hf.bounds;
    const fwdX = Math.sin(bearing * RAD);
    const fwdZ = -Math.cos(bearing * RAD);
    const nextWanted = new Map<string, WantedChunk>();

    for (let l = 0; l < levels.length; l++) {
      const lv = levels[l];
      const S = lv.chunkSize;
      const rOutMax = lv.outer * 1.1;
      const rInMin = lv.inner * 0.9;
      const minX = Math.max(eye.x - rOutMax, bounds[0]);
      const maxX = Math.min(eye.x + rOutMax, bounds[2]);
      const minZ = Math.max(eye.z - rOutMax, bounds[1]);
      const maxZ = Math.min(eye.z + rOutMax, bounds[3]);
      if (minX >= maxX || minZ >= maxZ) continue;
      const cx0 = Math.floor(minX / S);
      const cx1 = Math.floor((maxX - 1e-6) / S);
      const cz0 = Math.floor(minZ / S);
      const cz1 = Math.floor((maxZ - 1e-6) / S);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cz = cz0; cz <= cz1; cz++) {
          const box = chunkBounds(S, cx, cz);
          const dNear = boxDistNear(eye.x, eye.z, box);
          if (dNear >= rOutMax) continue;
          const dFar = boxDistFar(eye.x, eye.z, box);
          if (dFar < rInMin) continue;
          const mx = (box[0] + box[2]) * 0.5 - eye.x;
          const mz = (box[1] + box[3]) * 0.5 - eye.z;
          const dCenter = Math.hypot(mx, mz);
          const fwdDot = mx * fwdX + mz * fwdZ;
          const cosA = dCenter > 1 ? fwdDot / dCenter : 1;
          // Match the camera's forward cone (~±48°, wider than 16:9 horizontal FOV) with chunk bounding-circle margin.
          const rHalf = S * 0.7071;
          const inView = dCenter <= rHalf || fwdDot + rHalf >= dCenter * 0.67;
          let priority: number;
          if (inView && l <= 1) {
            priority = dNear * (1.2 - 0.8 * Math.max(0, cosA));
          } else if (inView) {
            priority = 2000 + dNear * (1.15 - 0.55 * Math.max(0, cosA));
          } else {
            priority = 100000 + dNear * (1.5 - 0.5 * cosA);
          }
          const key = chunkKey(l, cx, cz);
          nextWanted.set(key, { key, level: l, cx, cz, box, priority });
        }
      }
    }

    wantedChunks = nextWanted;
    const nextActive = new Map<string, ChunkRecord>();
    const missing: WantedChunk[] = [];

    for (const w of nextWanted.values()) {
      const rec = cache.get(w.key);
      if (rec) {
        nextActive.set(w.key, rec);
        if (rec.dirty) {
          missing.push({ ...w, priority: w.priority + 500 });
        }
      } else {
        missing.push(w);
        // Keep an already-cached immediate parent visible as temporary fallback until this chunk is ready.
        if (w.level + 1 < levels.length) {
          const pLevel = w.level + 1;
          const pKey = chunkKey(pLevel, Math.floor(w.cx / 2), Math.floor(w.cz / 2));
          const parent = cache.get(pKey);
          if (parent && boxDistFar(eye.x, eye.z, parent.box) >= levels[pLevel].fallbackInner * 0.9) {
            nextActive.set(pKey, parent);
          }
        }
      }
    }

    for (const rec of [...activeChunks.values()]) {
      if (!nextActive.has(rec.key)) removeActiveRecord(rec);
    }
    let shadowTouched = false;
    for (const rec of nextActive.values()) {
      setRecordChildMask(rec, computeChildMask(rec));
      if (addActiveRecord(rec)) shadowTouched = true;
    }
    evictLru();

    missing.sort((a, b) => a.priority - b.priority);
    buildQueue = missing;
    if (shadowTouched) {
      pendingShadowNotify = true;
      flushShadowCommit(false);
    }
  };

  let lastShadowNotify = 0;
  let pendingShadowNotify = false;
  const flushShadowCommit = (force: boolean) => {
    if (!pendingShadowNotify) return;
    const now = performance.now();
    if (!force && now - lastShadowNotify < 1200) return;
    pendingShadowNotify = false;
    lastShadowNotify = now;
    onCommit?.(true);
  };

  const commitChunk = (rec: ChunkRecord) => {
    const prev = cache.get(rec.key);
    if (prev) {
      if (prev.active) removeActiveRecord(prev);
      disposeRecord(prev);
      cachedBytes -= prev.bytes;
      cache.delete(rec.key);
    }
    cache.set(rec.key, rec);
    cachedBytes += rec.bytes;

    let shadowTouched = false;
    if (wantedChunks.has(rec.key)) {
      setRecordChildMask(rec, computeChildMask(rec));
      if (!prev) applyStreamFade(rec);
      shadowTouched = addActiveRecord(rec);
    }
    // Notify immediate parent chunk so its fallback quadrant hands off to this finer chunk atomically.
    if (rec.level + 1 < levels.length) {
      const pKey = chunkKey(rec.level + 1, Math.floor(rec.cx / 2), Math.floor(rec.cz / 2));
      const parent = activeChunks.get(pKey);
      if (parent) {
        const nextMask = computeChildMask(parent);
        setRecordChildMask(parent, nextMask);
        if (nextMask === 15 && !wantedChunks.has(pKey)) {
          removeActiveRecord(parent);
        }
      }
    }
    evictLru();
    if (shadowTouched) {
      pendingShadowNotify = true;
      flushShadowCommit(false);
    }
  };

  let pumpRunId = 0;
  let pumpPromise: Promise<void> | null = null;
  let buildingChunk: WantedChunk | null = null;
  let buildingInvalidated = false;
  const initialWaiters: { maxPriority: number; resolve: () => void }[] = [];

  const checkInitialWaiters = () => {
    for (let i = initialWaiters.length - 1; i >= 0; i--) {
      const waiter = initialWaiters[i];
      const stillPending =
        (buildingChunk !== null && buildingChunk.priority < waiter.maxPriority) ||
        buildQueue.some(w => w.priority < waiter.maxPriority);
      if (!stillPending) {
        initialWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
  };

  const resolveAllInitialWaiters = () => {
    while (initialWaiters.length > 0) initialWaiters.pop()!.resolve();
  };

  const ensurePump = (): Promise<void> => {
    if (pumpPromise) return pumpPromise;
    if (buildQueue.length === 0) return Promise.resolve();
    const runId = ++pumpRunId;
    let finished = false;
    let work: Promise<void> | null = null;
    work = (async () => {
      try {
        // Yield once before pumping so consecutive invalidations coalesce and old trees remain untouched synchronously.
        await yieldFrameWork(0, undefined, true);
        let sliceStart = performance.now();
        let hadNear = buildQueue.some((w) => w.level <= 1 && w.priority < 2000);
        while (runId === pumpRunId && buildQueue.length > 0) {
          const item = buildQueue.shift()!;
          const existing = cache.get(item.key);
          if (existing && !existing.dirty) continue;
          if (!wantedChunks.has(item.key)) continue;

          buildingChunk = item;
          buildingInvalidated = false;
          const lv = levels[item.level];
          const bounds = hf.bounds;
          const cellsPerSide = Math.round(lv.chunkSize / lv.step);
          const i0 = item.cx * cellsPerSide;
          const j0 = item.cz * cellsPerSide;
          const i1 = i0 + cellsPerSide;
          const j1 = j0 + cellsPerSide;
          const b0 = bounds[0], b1 = bounds[1], b2 = bounds[2], b3 = bounds[3];
          const treeDepth = lv.treeDepth;
          const highPriority = item.priority < 100000;

          resetScratch();
          let scanned = 0;
          let aborted = false;

          outer: for (let i = i0; i < i1; i++) {
            for (let j = j0; j < j1; j++) {
              if (++scanned % 64 === 0) {
                const elapsed = performance.now() - sliceStart;
                if (!hasFrameBudget(elapsed)) {
                  await yieldFrameWork(elapsed, undefined, highPriority);
                  sliceStart = performance.now();
                  if (runId !== pumpRunId || !wantedChunks.has(item.key) || buildingInvalidated) {
                    aborted = true;
                    break outer;
                  }
                }
              }
              let ix = i, iz = j;
              for (let depth = treeDepth; depth > 0; depth--) {
                const child = hashCell(ix, iz, depth) & 3;
                ix = 2 * ix + (child & 1);
                iz = 2 * iz + (child >>> 1);
              }
              const jitter = hashCell(ix, iz, 41);
              const x = (ix + 0.1 + ((jitter & 65535) / 65536) * 0.8) * fine;
              const z = (iz + 0.1 + ((jitter >>> 16) / 65536) * 0.8) * fine;
              if (x < b0 || x >= b2 || z < b1 || z >= b3) continue;
              populateCell(x, z, hashCell(ix, iz, 173) / 4294967296, lv);
            }
          }

          const wasInvalidated = buildingInvalidated;
          buildingChunk = null;
          buildingInvalidated = false;

          if (runId !== pumpRunId) return;
          if (aborted) {
            if (wasInvalidated && wantedChunks.has(item.key)) {
              buildQueue.unshift(item);
            }
            continue;
          }
          const rec = finalizeScratchChunk(lv, item.cx, item.cz, item.box);
          commitChunk(rec);
          checkInitialWaiters();
          if (hadNear && !buildQueue.some((w) => w.level <= 1 && w.priority < 2000)) {
            hadNear = false;
            flushShadowCommit(true);
          }

          const elapsed = performance.now() - sliceStart;
          if (!hasFrameBudget(elapsed) && buildQueue.length > 0) {
            await yieldFrameWork(elapsed, undefined, buildQueue[0].priority < 100000);
            sliceStart = performance.now();
          }
        }
        flushShadowCommit(true);
      } finally {
        finished = true;
        buildingChunk = null;
        buildingInvalidated = false;
        resolveAllInitialWaiters();
        if (pumpPromise === work) pumpPromise = null;
      }
    })();
    if (!finished) pumpPromise = work;
    return work;
  };

  function plant(eye: { x: number; z: number }, bearing: number) {
    pumpRunId++;
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    const bounds = hf.bounds;
    while (buildQueue.length > 0) {
      const item = buildQueue.shift()!;
      const existing = cache.get(item.key);
      if (existing && !existing.dirty) continue;
      const rec = buildChunkSync(levels[item.level], item.cx, item.cz, item.box, bounds);
      commitChunk(rec);
    }
  }

  function plantAsync(eye: { x: number; z: number }, bearing: number): Promise<void> {
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    return ensurePump();
  }

  /**
   * Resolve as soon as foreground/midground in-view chunks (priority < maxPriority) are committed,
   * while continuing to stream distant and behind-camera chunks in the background.
   */
  function plantInitialAsync(eye: { x: number; z: number }, bearing: number, maxPriority = 4500): Promise<void> {
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    const hasPendingNear =
      (buildingChunk !== null && buildingChunk.priority < maxPriority) ||
      buildQueue.some(w => w.priority < maxPriority);
    const work = ensurePump();
    if (!hasPendingNear) return Promise.resolve();
    return new Promise<void>(resolve => {
      initialWaiters.push({ maxPriority, resolve });
      void work.then(() => checkInitialWaiters());
    });
  }

  const cancelPlant = () => {
    pumpRunId++;
    pumpPromise = null;
    buildQueue = [];
    resolveAllInitialWaiters();
  };

  /** Enable smooth dithered fade-in for newly streamed chunks once the live scene is visible. */
  const enableStreamFade = () => {
    streamFadeEnabled = true;
  };

  /** Add a late-loaded aerial photograph or GPU-sampled KTX2 pixel crop for crown colour tinting. */
  const addPhotoSampler = (
    photoOrSource: HTMLImageElement | ImageBitmap | ForestPhotoSource,
    box?: Box,
    uv?: Box,
  ) => {
    if (box) {
      samplers.push(makePhotoSampler({ photo: photoOrSource as HTMLImageElement | ImageBitmap, box, uv }));
    } else {
      samplers.push(makePhotoSampler(photoOrSource as ForestPhotoSource));
    }
  };

  /** Upgrade coverage/biome samplers after streaming full-extent maps without rebuilding unchanged near chunks. */
  const updateCoverage = (
    nextCoverage: (x: number, z: number) => number,
    nextEvergreenAt?: (x: number, z: number) => number | null,
    nextPhotoFallback?: boolean,
    untouchedBox?: Box,
  ): Promise<void> => {
    coverageFn = nextCoverage;
    if (nextEvergreenAt !== undefined) evergreenFn = nextEvergreenAt;
    if (nextPhotoFallback !== undefined) photoFallbackFlag = nextPhotoFallback;
    const isInsideUntouched = (b: Box) =>
      untouchedBox !== undefined &&
      b[0] >= untouchedBox[0] &&
      b[1] >= untouchedBox[1] &&
      b[2] <= untouchedBox[2] &&
      b[3] <= untouchedBox[3];
    for (const [key, rec] of [...cache]) {
      if (isInsideUntouched(rec.box)) continue;
      if (rec.active) {
        rec.dirty = true;
      } else {
        disposeRecord(rec);
        cachedBytes -= rec.bytes;
        cache.delete(key);
      }
    }
    if (buildingChunk && !isInsideUntouched(buildingChunk.box)) {
      buildingInvalidated = true;
    }
    if (!planted) return Promise.resolve();
    syncActive(planted.eye, planted.bearing);
    return ensurePump();
  };

  function follow(eye: { x: number; z: number }, bearing: number): Promise<void> | undefined {
    uForestEye.value.set(eye.x, eye.z);
    const stepDist = quality > 0.75 ? 24 : 32;
    const moved = !syncEye || Math.hypot(eye.x - syncEye.x, eye.z - syncEye.z) >= stepDist;
    const deltaBearing = Math.abs((((bearing - syncBearing) % 360) + 540) % 360 - 180);
    const turned = buildQueue.length > 0 && deltaBearing >= 25;
    if (!moved && !turned) return undefined;
    planted = { eye: { x: eye.x, z: eye.z }, bearing };
    syncActive(eye, bearing);
    return buildQueue.length > 0 ? ensurePump() : undefined;
  }

  function refreshExclusions(region?: Box | Box[]): Promise<void> {
    const boxes = !region ? null : Array.isArray(region[0]) ? (region as Box[]) : [region as Box];
    const touches = (chunkBox: Box, level: number): boolean => {
      if (!boxes) return true;
      const pad = level >= 3 ? 64 : 16;
      for (let i = 0; i < boxes.length; i++) {
        if (boxesOverlap(chunkBox, boxes[i], pad)) return true;
      }
      return false;
    };

    for (const [key, rec] of [...cache]) {
      if (!touches(rec.box, rec.level)) continue;
      if (rec.active) {
        rec.dirty = true;
      } else {
        disposeRecord(rec);
        cachedBytes -= rec.bytes;
        cache.delete(key);
      }
    }
    if (buildingChunk && touches(buildingChunk.box, buildingChunk.level)) {
      buildingInvalidated = true;
    }
    if (!planted) return Promise.resolve();
    syncActive(planted.eye, planted.bearing);
    return ensurePump();
  }

  function setShadowRegion(box: THREE.Box3) {
    shadowBox = [box.min.x, box.min.z, box.max.x, box.max.z];
    for (const rec of activeChunks.values()) {
      for (let i = 0; i < rec.meshes.length; i++) {
        applyShadowLayer(rec.meshes[i], rec.box);
      }
    }
    for (let i = 0; i < extraMeshes.length; i++) {
      applyShadowLayer(extraMeshes[i].mesh, extraMeshes[i].box);
    }
  }

  function dispose() {
    cancelPlant();
    for (const rec of cache.values()) {
      if (rec.active) {
        for (let i = 0; i < rec.meshes.length; i++) group.remove(rec.meshes[i]);
      }
      disposeRecord(rec);
    }
    cache.clear();
    activeChunks.clear();
    cachedBytes = 0;
    for (let i = 0; i < extraMeshes.length; i++) {
      group.remove(extraMeshes[i].mesh);
      extraMeshes[i].mesh.geometry.dispose();
    }
    extraMeshes.length = 0;
    count = 0;
    for (const g of new Set([...crownLods, ...cedarLods])) g.dispose();
    for (const m of colorMaterials.values()) m.dispose();
    for (const m of depthMaterials.values()) m.dispose();
    colorMaterials.clear();
    depthMaterials.clear();
  }

  return {
    group,
    plant,
    plantAsync,
    plantInitialAsync,
    enableStreamFade,
    addPhotoSampler,
    updateCoverage,
    follow,
    cancelPlant,
    contains,
    refreshExclusions,
    setShadowRegion,
    setCacheLimit(bytes: number) {
      maxCacheBytes = Math.max(2 * 1024 * 1024, Math.round(bytes));
      evictLru();
    },
    dispose,
    get count() { return count; },
    get cachedBytes() { return cachedBytes; },
    get cachedChunks() { return cache.size; },
    get pendingChunks() { return buildQueue.length + (buildingChunk ? 1 : 0); },
  };
}

/** An axis-aligned block: centre, size, and a shade (0..1, 0 for none) shared by its faces. */
type Block = { c: [number, number, number]; s: [number, number, number]; shade: number; bark: number };

const FACES: { n: [number, number, number]; corners: [number, number, number][] }[] = [
  { n: [1, 0, 0], corners: [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]] },
  { n: [-1, 0, 0], corners: [[-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, -1, -1]] },
  { n: [0, 1, 0], corners: [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]] },
  { n: [0, -1, 0], corners: [[-1, -1, 1], [-1, -1, -1], [1, -1, -1], [1, -1, 1]] },
  { n: [0, 0, 1], corners: [[1, -1, 1], [1, 1, 1], [-1, 1, 1], [-1, -1, 1]] },
  { n: [0, 0, -1], corners: [[-1, -1, -1], [-1, 1, -1], [1, 1, -1], [1, -1, -1]] },
];

/** Each face has four distinct shaded corners; its two triangles can reuse two of them. */
function blocksGeometry(blocks: Block[], hidden: (b: Block, n: [number, number, number]) => boolean = () => false) {
  const pos: number[] = [], nrm: number[] = [], vox: number[] = [], bark: number[] = [];
  const indices: number[] = [];
  for (const b of blocks) {
    for (const f of FACES) {
      if (hidden(b, f.n)) continue;
      const first = vox.length;
      indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
      for (const [x, y, z] of f.corners) {
        pos.push(b.c[0] + x * b.s[0] / 2, b.c[1] + y * b.s[1] / 2, b.c[2] + z * b.s[2] / 2);
        nrm.push(...f.n);
        vox.push(b.shade);
        bark.push(b.bark);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('aVox', new THREE.Float32BufferAttribute(vox, 1));
  g.setAttribute('aBark', new THREE.Float32BufferAttribute(bark, 1));
  return g;
}

/**
 * A broadleaf crown of blocks filling the same two flattened blobs as the smooth crown, with a few
 * blocks knocked off the surface so the outline is ragged, and a square trunk.
 */
function voxelCrown() {
  const r = rng(77);
  const S = 0.16;
  const inside = (x: number, y: number, z: number) => {
    const a = (x / 0.5) ** 2 + ((y - 0.62) / 0.35) ** 2 + (z / 0.5) ** 2;
    const b = ((x - 0.18) / 0.36) ** 2 + ((y - 0.86) / 0.27) ** 2 + ((z - 0.1) / 0.36) ** 2;
    return Math.min(a, b);
  };
  const cells = new Set<string>();
  const blocks: Block[] = [];
  for (let i = -4; i <= 4; i++) for (let j = 0; j <= 8; j++) for (let k = -4; k <= 4; k++) {
    const x = i * S, y = 0.26 + j * S, z = k * S;
    const d = inside(x, y, z);
    // the outermost shell is thinned at random
    if (d > 1.05 || (d > 0.7 && r() < 0.3)) continue;
    cells.add(`${i},${j},${k}`);
    blocks.push({ c: [x, y, z], s: [S, S, S], shade: 0.05 + r() * 0.95, bark: 0 });
  }
  const key = (b: Block) => [Math.round(b.c[0] / S), Math.round((b.c[1] - 0.26) / S), Math.round(b.c[2] / S)];
  const crown = blocksGeometry(blocks, (b, n) => {
    if (n[1] < 0) return true;
    const [i, j, k] = key(b);
    return cells.has(`${i + n[0]},${j + n[1]},${k + n[2]}`);
  });
  const trunk = blocksGeometry([{ c: [0, 0.2, 0], s: [0.08, 0.4, 0.08], shade: 0.5, bark: 1 }], (_b, n) => n[1] < 0);
  return mergeGeometries([crown, trunk]);
}

/** A cedar as a stack of shrinking square tiers. */
function voxelCedar(tiers = 5, hidden?: (b: Block, n: [number, number, number]) => boolean) {
  const blocks: Block[] = [];
  for (let t = 0; t < tiers; t++) {
    const w = 0.95 * (1 - t / tiers) + 0.06;
    const h = 0.75 / tiers;
    blocks.push({ c: [0, 0.25 + h * (t + 0.5), 0], s: [w, h, w], shade: 0.25 + 0.6 * ((t * 0.37) % 1), bark: 0 });
  }
  if (tiers > 2) blocks.push({ c: [0, 0.14, 0], s: [0.07, 0.28, 0.07], shade: 0.5, bark: 1 });
  return blocksGeometry(blocks, hidden);
}

type Peak = { cx: number; cz: number; baseY: number; topY: number; rx: number; rz: number; shade: number };

/** Open-bottom 4-sided faceted peaks (4 triangles per crown) for distant stands and clumps. */
function peaksGeometry(peaks: Peak[]) {
  const pos: number[] = [], nrm: number[] = [], vox: number[] = [], bark: number[] = [];
  const indices: number[] = [];
  for (const p of peaks) {
    const h = p.topY - p.baseY;
    const x0 = p.cx - p.rx, x1 = p.cx + p.rx;
    const z0 = p.cz - p.rz, z1 = p.cz + p.rz;
    const nyZ = Math.hypot(p.rz * 0.45, h), nyX = Math.hypot(p.rx * 0.45, h);
    const faces: [[number, number, number], [number, number, number], [number, number, number], [number, number, number]][] = [
      [[p.cx, p.topY, p.cz], [x1, p.baseY, z0], [x0, p.baseY, z0], [0, (p.rz * 0.45) / nyZ, -h / nyZ]],
      [[p.cx, p.topY, p.cz], [x1, p.baseY, z1], [x1, p.baseY, z0], [h / nyX, (p.rx * 0.45) / nyX, 0]],
      [[p.cx, p.topY, p.cz], [x0, p.baseY, z1], [x1, p.baseY, z1], [0, (p.rz * 0.45) / nyZ, h / nyZ]],
      [[p.cx, p.topY, p.cz], [x0, p.baseY, z0], [x0, p.baseY, z1], [-h / nyX, (p.rx * 0.45) / nyX, 0]],
    ];
    for (const [a, b, c, n] of faces) {
      const first = vox.length;
      indices.push(first, first + 1, first + 2);
      pos.push(...a, ...b, ...c);
      nrm.push(...n, ...n, ...n);
      vox.push(p.shade, p.shade, p.shade);
      bark.push(0, 0, 0);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('aVox', new THREE.Float32BufferAttribute(vox, 1));
  g.setAttribute('aBark', new THREE.Float32BufferAttribute(bark, 1));
  return g;
}
