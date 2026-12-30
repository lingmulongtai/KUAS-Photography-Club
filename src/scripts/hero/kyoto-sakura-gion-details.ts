import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env.ts';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import type { QualityTier } from './adaptive-quality.ts';
import { rng } from './util.ts';

export interface SakuraGionBudget {
  canopyClusters: number;
  canopyMaxDist: number;
  propsMaxDist: number;
  propsEnabled: boolean;
}

const TIER_BUDGETS: readonly SakuraGionBudget[] = [
  { canopyClusters: 0, canopyMaxDist: 0, propsMaxDist: 0, propsEnabled: false },
  { canopyClusters: 90, canopyMaxDist: 56, propsMaxDist: 140, propsEnabled: true },
  { canopyClusters: 180, canopyMaxDist: 68, propsMaxDist: 185, propsEnabled: true },
  { canopyClusters: 280, canopyMaxDist: 80, propsMaxDist: 220, propsEnabled: true },
  { canopyClusters: 360, canopyMaxDist: 92, propsMaxDist: 250, propsEnabled: true },
];

export function sakuraGionBudgetForTier(tier: QualityTier | number): SakuraGionBudget {
  const idx = Math.max(0, Math.min(TIER_BUDGETS.length - 1, Math.round(Number.isFinite(tier) ? tier : 0)));
  return { ...TIER_BUDGETS[idx] };
}

export interface KyotoSakuraGionResult {
  group: THREE.Group;
  canopyCount: number;
  propCount: number;
  update(camPos: THREE.Vector3): void;
  setQualityTier(tier: QualityTier | number): void;
  setUserVisible(visible: boolean): void;
  dispose(): void;
}

/**
 * Multi-card overhanging cherry blossom cluster + dark-bark branching fork geometry (~120 triangles).
 * Part ID: 0 = dark cherry bark branch, 1 = airy blossom cluster petal card (alpha cutout in FS).
 */
function buildSakuraCanopyTemplate(): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const parts: number[] = [];
  const indices: number[] = [];
  let vOff = 0;

  const append = (src: THREE.BufferGeometry, partId: number) => {
    const p = src.getAttribute('position');
    const n = src.getAttribute('normal');
    const uv = src.getAttribute('uv');
    const idx = src.getIndex();
    for (let i = 0; i < p.count; i++) {
      positions.push(p.getX(i), p.getY(i), p.getZ(i));
      normals.push(n.getX(i), n.getY(i), n.getZ(i));
      uvs.push(uv ? uv.getX(i) : 0.5, uv ? uv.getY(i) : 0.5);
      parts.push(partId);
    }
    if (idx) {
      for (let i = 0; i < idx.count; i++) indices.push(vOff + idx.getX(i));
    } else {
      for (let i = 0; i < p.count; i++) indices.push(vOff + i);
    }
    vOff += p.count;
    src.dispose();
  };

  // Sculpted overarching dark cherry branches fanning from crown fork (y = 2.6..4.8 m)
  const branchSpecs: [number, number, number, number, number][] = [
    [0.0, 0.55, 0.0, 2.5, 0.14],
    [1.1, 0.62, 0.5, 2.2, 0.11],
    [-1.0, 0.58, 0.6, 2.2, 0.11],
    [0.4, 0.52, -1.1, 2.1, 0.11],
  ];
  for (let b = 0; b < branchSpecs.length; b++) {
    const [bx, tilt, bz, len, rad] = branchSpecs[b];
    const cyl = new THREE.CylinderGeometry(rad * 0.55, rad, len, 5);
    cyl.translate(0, len * 0.5, 0);
    cyl.rotateZ(tilt * (bx >= 0 ? -1 : 1));
    cyl.rotateX(bz * 0.35);
    cyl.translate(bx * 0.25, 2.35, bz * 0.25);
    append(cyl, 0);
  }

  // 7 airy crossing blossom flower-cluster cards letting sky & backlit sunlight filter through
  const cardSpecs: [number, number, number, number, number, number][] = [
    [0.0, 4.4, 0.0, 3.6, 0.22, 0.0],
    [1.4, 3.8, 0.6, 2.9, 0.42, 0.6],
    [-1.4, 3.9, 0.5, 2.9, -0.38, 1.4],
    [0.5, 3.7, -1.4, 2.8, 0.34, 2.2],
    [-0.6, 4.2, -1.1, 2.6, -0.30, 2.9],
    [1.0, 4.6, -0.6, 2.4, 0.18, 0.9],
    [-0.9, 3.4, 1.3, 2.5, -0.45, 1.9],
  ];
  for (const [cx, cy, cz, size, rx, ry] of cardSpecs) {
    const plane = new THREE.PlaneGeometry(size, size);
    plane.rotateX(-Math.PI * 0.5 + rx);
    plane.rotateY(ry);
    plane.translate(cx, cy, cz);
    append(plane, 1);
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  merged.setAttribute('aPart', new THREE.Float32BufferAttribute(parts, 1));
  merged.setIndex(indices);
  return merged;
}

export const SAKURA_CANOPY_VS = /* glsl */ `
  attribute float aPart;
  attribute vec4 aTreePose; // xyz = local pos, w = yaw
  attribute vec2 aTreeMeta; // x = scale, y = seed

  uniform float uTime;
  uniform float uCanopyMaxDist;

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec2 vUv;
  varying float vPart;
  varying float vSeed;
  varying float vFade;

  void main() {
    vec3 baseWorld = (modelMatrix * vec4(aTreePose.xyz, 1.0)).xyz;
    float d = length(baseWorld - cameraPosition);
    if (d > uCanopyMaxDist) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vWorld = baseWorld;
      vNormalW = vec3(0.0, 1.0, 0.0);
      vUv = uv;
      vPart = aPart;
      vSeed = aTreeMeta.y;
      vFade = 0.0;
      return;
    }

    float c = cos(aTreePose.w);
    float s = sin(aTreePose.w);
    vec3 p = position * aTreeMeta.x;
    vec3 n = normal;

    // Gentle spring breeze sway on outer blossom clusters (freezes cleanly under World Freeze via uTime)
    if (aPart > 0.5) {
      float sway = sin(uTime * 1.15 + aTreeMeta.y * 6.28318 + p.x * 0.6) * 0.09 * clamp((p.y - 2.2) * 0.4, 0.0, 1.0);
      p.x += sway;
      p.z += sway * 0.6;
    }

    vec3 rotP = vec3(p.x * c - p.z * s, p.y, p.x * s + p.z * c);
    vec3 rotN = vec3(n.x * c - n.z * s, n.y, n.x * s + n.z * c);
    vec4 wp = modelMatrix * vec4(aTreePose.xyz + rotP, 1.0);
    vec3 rawN = mat3(modelMatrix) * rotN;
    vec3 normW = rawN * inversesqrt(max(dot(rawN, rawN), 1e-6));

    vWorld = wp.xyz;
    vNormalW = normW;
    vUv = uv;
    vPart = aPart;
    vSeed = aTreeMeta.y;
    vFade = 1.0 - smoothstep(uCanopyMaxDist * 0.62, uCanopyMaxDist, d);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

export const SAKURA_CANOPY_FS = /* glsl */ `
  ${ENV_GLSL}
  ${VALLEY_MIST_GLSL}

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec2 vUv;
  varying float vPart;
  varying float vSeed;
  varying float vFade;

  void main() {
    float springVis = smoothstep(0.06, 0.62, uSpring) * (1.0 - smoothstep(0.25, 0.72, uSnow)) * vFade;
    if (springVis <= 0.01) discard;

    vec3 n = vNormalW * inversesqrt(max(dot(vNormalW, vNormalW), 1e-6));
    if (!gl_FrontFacing) n = -n;

    vec3 alb;
    if (vPart < 0.5) {
      // Dark Japanese cherry bark (Somei-Yoshino mahogany charcoal)
      alb = vec3(0.11, 0.085, 0.075);
    } else {
      // Airy lace-like blossom cluster silhouette letting blue sky & golden sunlight pierce through
      vec2 centered = vUv - 0.5;
      float r = length(centered);
      if (r > 0.49) discard;
      float clusterA = vnoise(vUv * 7.5 + vec2(vSeed * 19.3, vSeed * 7.1));
      float clusterB = vnoise(vUv * 18.0 - vec2(vSeed * 11.7, vSeed * 23.1));
      float mask = (1.0 - smoothstep(0.18, 0.48, r)) * (0.45 + 0.55 * clusterA) + clusterB * 0.34;
      if (mask < mix(0.62, 0.42, springVis)) discard;
      // Soft pearl-pink petal variation from inner blush to sunlit ivory-pink tips
      alb = mix(vec3(0.84, 0.60, 0.68), vec3(0.97, 0.85, 0.89), smoothstep(0.35, 0.88, clusterB));
    }

    vec3 toCam = cameraPosition - vWorld;
    vec3 viewDir = toCam * inversesqrt(max(dot(toCam, toCam), 1e-6));
    float ndl = max(dot(n, uSunDir), 0.0);
    vec3 lit = alb * (skyLight(n) * 0.92 + uSunLight * ndl * 0.72 + uMoonLight * max(dot(n, uMoonDir), 0.0));

    if (vPart > 0.5) {
      // Delicate backlit petal translucency + warm yozakura underside bounce at night (bloom-safe!)
      float backDot = max(dot(-viewDir, uSunDir), 0.0);
      float sss = (0.28 + 0.72 * backDot * backDot) * smoothstep(0.02, 0.32, uSunDir.y);
      lit += uSunLight * alb * vec3(1.06, 0.90, 0.96) * (sss * 0.30);
      float luma = dot(lit, vec3(0.2126, 0.7152, 0.0722));
      if (luma > 0.88) {
        float soft = 0.88 + (0.15 * (luma - 0.88)) / (0.15 + (luma - 0.88));
        lit *= soft / max(luma, 1e-4);
      }
      lit += alb * vec3(0.32, 0.17, 0.16) * smoothstep(0.18, 0.82, uCity) * 0.65;
    }

    vec3 col = applyHaze(lit, vec3(0.0), vWorld);
    col = applyValleyMist(col, vWorld);
    gl_FragColor = vec4(col, 1.0);
  }
`;

/**
 * Traditional Gion / Shirakawa / Philosopher's Path street props (1 merged static BufferGeometry):
 *   - Wooden square Andon (行灯) street lanterns with warm washi-paper glow at dusk/night
 *   - Red felt Shogi (床几) tea benches & crimson Wagasa (和傘) parasols outside Gion teahouses
 *   - Vermilion lacquered wooden canal bridge railings (朱色欄干) along Gion Shirakawa & Philosopher's Path
 */
export const GION_PROPS_VS = /* glsl */ `
  attribute vec3 aColor;
  attribute float aEmit;

  uniform float uPropsMaxDist;

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vColor;
  varying float vEmit;

  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    float d = length(wp.xyz - cameraPosition);
    if (d > uPropsMaxDist) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vWorld = wp.xyz;
      vNormalW = vec3(0.0, 1.0, 0.0);
      vColor = aColor;
      vEmit = 0.0;
      return;
    }
    vec3 rawN = mat3(modelMatrix) * normal;
    vWorld = wp.xyz;
    vNormalW = rawN * inversesqrt(max(dot(rawN, rawN), 1e-6));
    vColor = aColor;
    vEmit = aEmit;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

export const GION_PROPS_FS = /* glsl */ `
  ${ENV_GLSL}
  ${VALLEY_MIST_GLSL}

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vColor;
  varying float vEmit;

  void main() {
    vec3 n = vNormalW * inversesqrt(max(dot(vNormalW, vNormalW), 1e-6));
    float ndl = max(dot(n, uSunDir), 0.0);
    vec3 lit = vColor * (skyLight(n) * 0.90 + uSunLight * ndl * 0.85 + uMoonLight * max(dot(n, uMoonDir), 0.0));
    // Warm traditional washi lantern glow at dusk/night, strictly calibrated below bloom whiteout
    vec3 emit = vEmit > 0.01 ? (vec3(1.00, 0.64, 0.28) * vEmit * smoothstep(0.06, 0.44, uCity)) : vec3(0.0);
    vec3 col = applyHaze(lit, emit, vWorld);
    col = applyValleyMistEmit(col, emit, vWorld);
    gl_FragColor = vec4(col, 1.0);
  }
`;

interface PropBuilder {
  positions: number[];
  normals: number[];
  colors: number[];
  emits: number[];
  indices: number[];
  vOff: number;
  count: number;
}

function appendPropGeo(
  b: PropBuilder,
  geo: THREE.BufferGeometry,
  color: readonly [number, number, number],
  emit = 0,
): void {
  const p = geo.getAttribute('position');
  const n = geo.getAttribute('normal');
  const idx = geo.getIndex();
  for (let i = 0; i < p.count; i++) {
    b.positions.push(p.getX(i), p.getY(i), p.getZ(i));
    b.normals.push(n.getX(i), n.getY(i), n.getZ(i));
    b.colors.push(color[0], color[1], color[2]);
    b.emits.push(emit);
  }
  if (idx) {
    for (let i = 0; i < idx.count; i++) b.indices.push(b.vOff + idx.getX(i));
  } else {
    for (let i = 0; i < p.count; i++) b.indices.push(b.vOff + i);
  }
  b.vOff += p.count;
  geo.dispose();
}

function addAndonLantern(b: PropBuilder, x: number, y: number, z: number, yaw: number): void {
  const cedar: [number, number, number] = [0.14, 0.09, 0.06];
  const washi: [number, number, number] = [0.82, 0.75, 0.60];
  const roof: [number, number, number] = [0.09, 0.085, 0.08];

  const post = new THREE.BoxGeometry(0.14, 1.95, 0.14);
  post.rotateY(yaw);
  post.translate(x, y + 0.975, z);
  appendPropGeo(b, post, cedar, 0);

  const paper = new THREE.BoxGeometry(0.34, 0.48, 0.34);
  paper.rotateY(yaw);
  paper.translate(x, y + 2.18, z);
  appendPropGeo(b, paper, washi, 0.64);

  const cap = new THREE.ConeGeometry(0.38, 0.22, 4);
  cap.rotateY(yaw + Math.PI * 0.25);
  cap.translate(x, y + 2.53, z);
  appendPropGeo(b, cap, roof, 0);
  b.count++;
}

function addTeahouseShogiAndWagasa(b: PropBuilder, x: number, y: number, z: number, yaw: number): void {
  const cedar: [number, number, number] = [0.15, 0.095, 0.06];
  const mosenRed: [number, number, number] = [0.56, 0.075, 0.085];
  const wagasaRed: [number, number, number] = [0.64, 0.09, 0.10];

  // Low wooden tea bench with vermilion felt cloth (赤い毛氈の床几)
  const legs = new THREE.BoxGeometry(1.45, 0.38, 0.56);
  legs.rotateY(yaw);
  legs.translate(x, y + 0.19, z);
  appendPropGeo(b, legs, cedar, 0);

  const cloth = new THREE.BoxGeometry(1.52, 0.08, 0.62);
  cloth.rotateY(yaw);
  cloth.translate(x, y + 0.41, z);
  appendPropGeo(b, cloth, mosenRed, 0);

  // Traditional Japanese bamboo & oil-paper parasol (和傘)
  const pole = new THREE.CylinderGeometry(0.032, 0.036, 2.35, 6);
  pole.translate(x, y + 1.18, z);
  appendPropGeo(b, pole, cedar, 0);

  const umbrella = new THREE.ConeGeometry(1.18, 0.34, 12);
  umbrella.translate(x, y + 2.38, z);
  appendPropGeo(b, umbrella, wagasaRed, 0);
  b.count++;
}

function addVermilionCanalRailing(
  b: PropBuilder,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  hf: { height(x: number, z: number): number },
): void {
  const dx = bx - ax;
  const dz = bz - az;
  const len = Math.hypot(dx, dz);
  if (len < 2) return;
  const yaw = -Math.atan2(dz, dx);
  const vermilion: [number, number, number] = [0.58, 0.11, 0.08];
  const goldCap: [number, number, number] = [0.68, 0.54, 0.22];

  const my = hf.height((ax + bx) * 0.5, (az + bz) * 0.5);
  if (!Number.isFinite(my)) return;

  // Top & mid horizontal rails
  for (const h of [0.92, 0.54]) {
    const rail = new THREE.BoxGeometry(len, 0.09, 0.09);
    rail.rotateY(yaw);
    rail.translate((ax + bx) * 0.5, my + h, (az + bz) * 0.5);
    appendPropGeo(b, rail, vermilion, 0);
  }
  // Vertical newel posts with giboshi (擬宝珠) bronze/gold caps
  const posts = Math.max(2, Math.round(len / 2.6) + 1);
  for (let i = 0; i < posts; i++) {
    const u = i / (posts - 1);
    const px = ax + dx * u;
    const pz = az + dz * u;
    const py = hf.height(px, pz);
    if (!Number.isFinite(py)) continue;
    const post = new THREE.BoxGeometry(0.13, 1.04, 0.13);
    post.rotateY(yaw);
    post.translate(px, py + 0.52, pz);
    appendPropGeo(b, post, vermilion, 0);
    if (i === 0 || i === posts - 1) {
      const finial = new THREE.ConeGeometry(0.085, 0.18, 6);
      finial.translate(px, py + 1.13, pz);
      appendPropGeo(b, finial, goldCap, 0);
    }
  }
  b.count++;
}

/** Curated Gion Shirakawa, Hanamikoji & Philosopher's Path street lantern/teahouse/bridge coordinates. */
const GION_ANDON_SPOTS: readonly [number, number, number][] = [
  // Hanamikoji (flanking both sides of the teahouse corridor)
  [1411, 14, 0.08], [1421, 14, 0.08],
  [1406, 52, 0.08], [1416, 52, 0.08],
  [1401, 90, 0.08], [1411, 90, 0.08],
  [1396, 128, 0.08], [1406, 128, 0.08],
  [1390, 168, 0.08], [1400, 168, 0.08],
  [1384, 206, 0.08], [1394, 206, 0.08],
  // Gion Shirakawa Tatsumi Bridge & stone-paved cherry canal walk
  [1268, -152, -0.22], [1298, -158, -0.22], [1330, -166, -0.22],
  [1362, -172, -0.22], [1396, -180, -0.22], [1430, -188, -0.22],
  // Philosopher's Path southern canal lamps
  [3216, -1665, 0.65], [3258, -1605, 0.65], [3304, -1548, 0.45],
  [3330, -1480, -0.15], [3318, -1395, -0.15],
];

const TEAHOUSE_WAGASA_SPOTS: readonly [number, number, number][] = [
  [1410, 34, 1.50],
  [1403, 112, 1.50],
  [1392, 188, 1.50],
  [1312, -162, 0.20],
  [1378, -176, 0.20],
  [3274, -1582, 0.80],
];

const VERMILION_BRIDGE_RAILS: readonly [number, number, number, number][] = [
  // Gion Shirakawa Tatsumi-bashi wooden canal footbridge rails
  [1342, -164, 1352, -168],
  [1340, -169, 1350, -173],
  // Philosopher's Path stone/timber footbridges
  [3284, -1570, 3292, -1564],
  [3326, -1495, 3334, -1494],
];

/**
 * Build Wave V close-range hybrid sakura blossom canopies (<92 m, spring only) and traditional
 * Kyoto street props (wooden Andon lanterns, red felt tea benches & wagasa parasols, vermilion railings).
 */
export function buildKyotoSakuraGionDetails(
  env: Env,
  hf: { height(x: number, z: number): number },
  options?: {
    tier?: QualityTier | number;
    cherryTrees?: readonly { x: number; y: number; z: number }[];
    isBlocked?: (x: number, z: number) => boolean;
  },
): KyotoSakuraGionResult {
  const initialTier = options?.tier ?? 2;
  const cherryTrees = options?.cherryTrees;
  const isBlocked = options?.isBlocked;
  const group = new THREE.Group();
  group.name = 'kyoto-sakura-gion-details';
  const random = rng(20260409);

  // 1. Collect close-range hybrid sakura canopies around real surveyed cherry trees + Gion Shirakawa walk
  const canopyList: { x: number; y: number; z: number; yaw: number; scale: number; seed: number }[] = [];
  const maxCanopies = TIER_BUDGETS[TIER_BUDGETS.length - 1].canopyClusters;

  // Guaranteed Gion Shirakawa canal-side cherries
  for (let i = 0; i < 14; i++) {
    const u = i / 13;
    const x = 1245 + u * 215 + (random() - 0.5) * 2.5;
    const z = -148 - u * 46 + (random() - 0.5) * 2.0;
    if (isBlocked?.(x, z)) continue;
    const y = hf.height(x, z);
    if (!Number.isFinite(y)) continue;
    canopyList.push({ x, y, z, yaw: random() * Math.PI * 2, scale: 0.92 + random() * 0.28, seed: random() });
  }

  if (cherryTrees && cherryTrees.length > 0) {
    const rem = Math.max(0, maxCanopies - canopyList.length);
    const stride = Math.max(1, Math.ceil(cherryTrees.length / Math.max(1, rem)));
    for (let i = 0; i < cherryTrees.length && canopyList.length < maxCanopies; i += stride) {
      const ct = cherryTrees[i];
      if (!Number.isFinite(ct.x) || !Number.isFinite(ct.y) || !Number.isFinite(ct.z)) continue;
      canopyList.push({
        x: ct.x,
        y: ct.y,
        z: ct.z,
        yaw: random() * Math.PI * 2,
        scale: 0.90 + random() * 0.34,
        seed: random(),
      });
    }
  }

  // Shuffle deterministically so lower Tiers sample evenly across Kamo River, Shirakawa & Philosopher's Path
  canopyList.sort((a, b) => a.seed - b.seed);
  const canopyCount = canopyList.length;

  const baseCanopy = buildSakuraCanopyTemplate();
  const canopyGeo = new THREE.InstancedBufferGeometry();
  canopyGeo.index = baseCanopy.index;
  canopyGeo.setAttribute('position', baseCanopy.getAttribute('position'));
  canopyGeo.setAttribute('normal', baseCanopy.getAttribute('normal'));
  canopyGeo.setAttribute('uv', baseCanopy.getAttribute('uv'));
  canopyGeo.setAttribute('aPart', baseCanopy.getAttribute('aPart'));

  const poses = new Float32Array(canopyCount * 4);
  const metas = new Float32Array(canopyCount * 2);
  for (let i = 0; i < canopyCount; i++) {
    const c = canopyList[i];
    poses[i * 4 + 0] = c.x;
    poses[i * 4 + 1] = c.y;
    poses[i * 4 + 2] = c.z;
    poses[i * 4 + 3] = c.yaw;
    metas[i * 2 + 0] = c.scale;
    metas[i * 2 + 1] = c.seed;
  }
  canopyGeo.setAttribute('aTreePose', new THREE.InstancedBufferAttribute(poses, 4));
  canopyGeo.setAttribute('aTreeMeta', new THREE.InstancedBufferAttribute(metas, 2));

  const uCanopyMaxDist = { value: sakuraGionBudgetForTier(initialTier).canopyMaxDist };
  const canopyMat = new THREE.ShaderMaterial({
    uniforms: { ...env, uCanopyMaxDist },
    vertexShader: SAKURA_CANOPY_VS,
    fragmentShader: SAKURA_CANOPY_FS,
    side: THREE.DoubleSide,
  });
  canopyMat.customProgramCacheKey = () => 'kyoto-sakura-canopy-v1';

  const canopyMesh = new THREE.Mesh(canopyGeo, canopyMat);
  canopyMesh.name = 'kyoto-sakura-canopy-mesh';
  canopyMesh.frustumCulled = false;
  group.add(canopyMesh);

  // 2. Build traditional Gion / Shirakawa / Philosopher's Path street props in 1 merged draw call
  const pb: PropBuilder = { positions: [], normals: [], colors: [], emits: [], indices: [], vOff: 0, count: 0 };
  for (const [x, z, yaw] of GION_ANDON_SPOTS) {
    if (isBlocked?.(x, z)) continue;
    const y = hf.height(x, z);
    if (Number.isFinite(y)) addAndonLantern(pb, x, y, z, yaw);
  }
  for (const [x, z, yaw] of TEAHOUSE_WAGASA_SPOTS) {
    if (isBlocked?.(x, z)) continue;
    const y = hf.height(x, z);
    if (Number.isFinite(y)) addTeahouseShogiAndWagasa(pb, x, y, z, yaw);
  }
  for (const [ax, az, bx, bz] of VERMILION_BRIDGE_RAILS) {
    addVermilionCanalRailing(pb, ax, az, bx, bz, hf);
  }

  const propsGeo = new THREE.BufferGeometry();
  propsGeo.setAttribute('position', new THREE.Float32BufferAttribute(pb.positions, 3));
  propsGeo.setAttribute('normal', new THREE.Float32BufferAttribute(pb.normals, 3));
  propsGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(pb.colors, 3));
  propsGeo.setAttribute('aEmit', new THREE.Float32BufferAttribute(pb.emits, 1));
  propsGeo.setIndex(pb.indices);

  const uPropsMaxDist = { value: sakuraGionBudgetForTier(initialTier).propsMaxDist };
  const propsMat = new THREE.ShaderMaterial({
    uniforms: { ...env, uPropsMaxDist },
    vertexShader: GION_PROPS_VS,
    fragmentShader: GION_PROPS_FS,
  });
  propsMat.customProgramCacheKey = () => 'kyoto-gion-props-v1';

  const propsMesh = new THREE.Mesh(propsGeo, propsMat);
  propsMesh.name = 'kyoto-gion-props-mesh';
  propsMesh.frustumCulled = false;
  group.add(propsMesh);

  let activeTier = initialTier;
  let userVisible = true;

  const syncVisibility = () => {
    const b = sakuraGionBudgetForTier(activeTier);
    const activeCanopies = Math.min(canopyCount, b.canopyClusters);
    canopyGeo.instanceCount = activeCanopies;
    uCanopyMaxDist.value = b.canopyMaxDist;
    const springActive = env.uSpring.value > 0.05 && env.uSnow.value < 0.72;
    canopyMesh.visible = userVisible && springActive && activeCanopies > 0;

    uPropsMaxDist.value = b.propsMaxDist;
    propsMesh.visible = userVisible && b.propsEnabled && pb.indices.length > 0;
  };
  syncVisibility();

  return {
    group,
    canopyCount,
    propCount: pb.count,
    update(_camPos: THREE.Vector3) {
      syncVisibility();
    },
    setQualityTier(tier: QualityTier | number) {
      activeTier = tier;
      syncVisibility();
    },
    setUserVisible(visible: boolean) {
      userVisible = Boolean(visible);
      syncVisibility();
    },
    dispose() {
      baseCanopy.dispose();
      canopyGeo.dispose();
      canopyMat.dispose();
      propsGeo.dispose();
      propsMat.dispose();
    },
  };
}
