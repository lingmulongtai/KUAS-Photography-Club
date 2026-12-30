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

  // Ground-rooted slender dark cherry trunk (fits neatly inside voxel-trees trunks and grounds standalone canal cherries)
  const trunk = new THREE.CylinderGeometry(0.13, 0.19, 2.55, 5);
  trunk.translate(0, 1.275, 0);
  append(trunk, 0);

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

    // Gentle spring breeze sway on outer blossom clusters (periodic uTime wrap avoids float32 drift)
    if (aPart > 0.5) {
      float tWrap = mod(uTime, 6283.1853);
      float sway = sin(tWrap * 1.15 + aTreeMeta.y * 6.28318 + p.x * 0.6) * 0.09 * clamp((p.y - 2.2) * 0.4, 0.0, 1.0);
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
    if (vPart < 0.5) {
      if (!gl_FrontFacing) n = -n;
    } else {
      // Upward-biased translucent blossom canopy normal so street-level views looking up stay airy & sunlit
      n = normalize(vec3(n.x * 0.45, max(abs(n.y), 0.72), n.z * 0.45));
    }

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
      // Physically calibrated linear pearl-pink petal variation (stays safely below bloom threshold)
      alb = mix(vec3(0.54, 0.38, 0.44), vec3(0.74, 0.61, 0.66), smoothstep(0.35, 0.88, clusterB));
    }

    vec3 toCam = cameraPosition - vWorld;
    vec3 viewDir = toCam * inversesqrt(max(dot(toCam, toCam), 1e-6));
    float ndl = vPart > 0.5 ? clamp(dot(n, uSunDir) * 0.5 + 0.5, 0.0, 1.0) : max(dot(n, uSunDir), 0.0);
    vec3 lit = alb * (skyLight(n) * 0.90 + uSunLight * ndl * 0.66 + uMoonLight * max(dot(n, uMoonDir), 0.0));

    if (vPart > 0.5) {
      // Delicate backlit petal translucency + warm yozakura underside bounce strictly below night bloom (0.14)
      float backDot = max(dot(-viewDir, uSunDir), 0.0);
      float sss = (0.28 + 0.72 * backDot * backDot) * smoothstep(0.02, 0.32, uSunDir.y);
      lit += uSunLight * alb * vec3(1.06, 0.90, 0.96) * (sss * 0.28);
      float luma = dot(lit, vec3(0.2126, 0.7152, 0.0722));
      if (luma > 0.88) {
        float soft = 0.88 + (0.14 * (luma - 0.88)) / (0.14 + (luma - 0.88));
        lit *= soft / max(luma, 1e-4);
      }
      lit += alb * vec3(0.16, 0.09, 0.085) * smoothstep(0.20, 0.84, uCity) * 0.46;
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
  attribute vec3 aAnchor;
  attribute vec3 aColor;
  attribute float aEmit;

  uniform float uPropsMaxDist;

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying vec3 vColor;
  varying float vEmit;

  void main() {
    // Per-prop anchor culling guarantees all 3 vertices of every triangle cull atomically (zero stretched shards)
    vec3 anchorW = (modelMatrix * vec4(aAnchor, 1.0)).xyz;
    float d = length(anchorW - cameraPosition);
    if (d > uPropsMaxDist) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vWorld = anchorW;
      vNormalW = vec3(0.0, 1.0, 0.0);
      vColor = aColor;
      vEmit = 0.0;
      return;
    }
    vec4 wp = modelMatrix * vec4(position, 1.0);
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
  anchors: number[];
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
  anchor: readonly [number, number, number],
  color: readonly [number, number, number],
  emit = 0,
): void {
  const p = geo.getAttribute('position');
  const n = geo.getAttribute('normal');
  const idx = geo.getIndex();
  for (let i = 0; i < p.count; i++) {
    b.positions.push(p.getX(i), p.getY(i), p.getZ(i));
    b.anchors.push(anchor[0], anchor[1], anchor[2]);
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
  const anchor: [number, number, number] = [x, y + 1.2, z];
  const cedar: [number, number, number] = [0.14, 0.09, 0.06];
  const washi: [number, number, number] = [0.82, 0.75, 0.60];
  const roof: [number, number, number] = [0.09, 0.085, 0.08];

  const post = new THREE.BoxGeometry(0.14, 1.95, 0.14);
  post.rotateY(yaw);
  post.translate(x, y + 0.975, z);
  appendPropGeo(b, post, anchor, cedar, 0);

  const paper = new THREE.BoxGeometry(0.34, 0.48, 0.34);
  paper.rotateY(yaw);
  paper.translate(x, y + 2.18, z);
  appendPropGeo(b, paper, anchor, washi, 0.64);

  const cap = new THREE.ConeGeometry(0.38, 0.22, 4);
  cap.rotateY(yaw + Math.PI * 0.25);
  cap.translate(x, y + 2.53, z);
  appendPropGeo(b, cap, anchor, roof, 0);
  b.count++;
}

function addTeahouseShogiAndWagasa(b: PropBuilder, x: number, y: number, z: number, yaw: number): void {
  const anchor: [number, number, number] = [x, y + 1.2, z];
  const cedar: [number, number, number] = [0.15, 0.095, 0.06];
  const mosenRed: [number, number, number] = [0.56, 0.075, 0.085];
  const wagasaRed: [number, number, number] = [0.64, 0.09, 0.10];

  // Low wooden tea bench with vermilion felt cloth (赤い毛氈の床几)
  const legs = new THREE.BoxGeometry(1.45, 0.38, 0.56);
  legs.rotateY(yaw);
  legs.translate(x, y + 0.19, z);
  appendPropGeo(b, legs, anchor, cedar, 0);

  const cloth = new THREE.BoxGeometry(1.52, 0.08, 0.62);
  cloth.rotateY(yaw);
  cloth.translate(x, y + 0.41, z);
  appendPropGeo(b, cloth, anchor, mosenRed, 0);

  // Traditional Japanese bamboo & oil-paper parasol (和傘)
  const pole = new THREE.CylinderGeometry(0.032, 0.036, 2.35, 6);
  pole.translate(x, y + 1.18, z);
  appendPropGeo(b, pole, anchor, cedar, 0);

  const umbrella = new THREE.ConeGeometry(1.18, 0.34, 12);
  umbrella.translate(x, y + 2.38, z);
  appendPropGeo(b, umbrella, anchor, wagasaRed, 0);
  b.count++;
}

function addVermilionCanalRailing(
  b: PropBuilder,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  hf: { height(x: number, z: number): number },
  isBlocked?: (x: number, z: number) => boolean,
): void {
  const dx = bx - ax;
  const dz = bz - az;
  const len = Math.hypot(dx, dz);
  if (len < 2) return;
  // Guard all span sample points against buildings/water/roads
  if (isBlocked) {
    for (let i = 0; i <= 4; i++) {
      const u = i / 4;
      if (isBlocked(ax + dx * u, az + dz * u)) return;
    }
  }
  const yaw = -Math.atan2(dz, dx);
  const vermilion: [number, number, number] = [0.58, 0.11, 0.08];
  const goldCap: [number, number, number] = [0.68, 0.54, 0.22];

  const mx = (ax + bx) * 0.5;
  const mz = (az + bz) * 0.5;
  const my = hf.height(mx, mz);
  if (!Number.isFinite(my)) return;
  const anchor: [number, number, number] = [mx, my + 0.6, mz];

  // Top & mid horizontal rails (level bridge railing aligned with posts at consistent height my)
  for (const h of [0.92, 0.54]) {
    const rail = new THREE.BoxGeometry(len, 0.09, 0.09);
    rail.rotateY(yaw);
    rail.translate(mx, my + h, mz);
    appendPropGeo(b, rail, anchor, vermilion, 0);
  }
  // Vertical newel posts with giboshi (擬宝珠) bronze/gold caps
  const posts = Math.max(2, Math.round(len / 2.6) + 1);
  for (let i = 0; i < posts; i++) {
    const u = i / (posts - 1);
    const px = ax + dx * u;
    const pz = az + dz * u;
    const post = new THREE.BoxGeometry(0.13, 1.04, 0.13);
    post.rotateY(yaw);
    post.translate(px, my + 0.52, pz);
    appendPropGeo(b, post, anchor, vermilion, 0);
    if (i === 0 || i === posts - 1) {
      const finial = new THREE.ConeGeometry(0.085, 0.18, 6);
      finial.translate(px, my + 1.13, pz);
      appendPropGeo(b, finial, anchor, goldCap, 0);
    }
  }
  b.count++;
}

/**
 * Curated Gion Hanamikoji, Gion Shirakawa Canal & Philosopher's Path coordinates
 * strictly verified against Kyoto buildings.bin & lines.bin (zero building/road/water collision).
 */
export const GION_ANDON_SPOTS: readonly [number, number, number][] = [
  // Hanamikoji stone-paved teahouse verge (outside road half-width = 2.25 m, clear of machiya facades)
  [1419.1, 22.9, 0.16], [1413.9, 22.1, 0.16],
  [1416.3, 40.2, 0.16],
  [1410.6, 75.7, 0.16], [1405.4, 74.8, 0.16],
  [1406.6, 100.9, 0.16], [1396.4, 127.0, 0.19],
  [1398.5, 143.9, 0.19], [1393.3, 142.9, 0.19],
  [1395.4, 159.8, 0.19], [1390.2, 158.8, 0.19],
  [1392.3, 175.7, 0.19], [1387.1, 174.7, 0.19],
  [1384.0, 190.6, 0.19], [1386.1, 207.5, 0.19], [1380.9, 206.5, 0.19],
  // Gion Shirakawa Canal stone embankment (north side of Shirakawa-minami-dori bordering real Shirakawa water z = -205..-235)
  [1236.5, -196.2, -0.22], [1260.3, -201.6, -0.22], [1284.1, -206.9, -0.22],
  [1308.0, -212.2, -0.22], [1331.8, -217.6, -0.22], [1355.6, -222.9, -0.22],
  [1370.9, -227.5, -0.58], [1378.4, -232.4, -0.58],
  // Philosopher's Path canal walk
  [3216.0, -1665.0, 0.65], [3258.0, -1605.0, 0.65], [3304.0, -1548.0, 0.45],
  [3330.0, -1480.0, -0.15], [3318.0, -1395.0, -0.15],
];

export const TEAHOUSE_WAGASA_SPOTS: readonly [number, number, number][] = [
  // Spacious teahouse forecourt pockets (>= 1.35 m clearance from buildings, roads & water)
  [1410.0, 23.0, 1.40],
  [1404.0, 67.0, 1.40],
  [1408.0, 111.0, 1.40],
  [1390.0, 203.0, 1.40],
  [1282.0, -204.0, 0.22],
  [1354.0, -232.0, 0.22],
  [3274.0, -1582.0, 0.80],
];

export const VERMILION_BRIDGE_RAILS: readonly [number, number, number, number][] = [
  // Real Gion Shirakawa Canal embankment & Tatsumi-bashi vermilion timber railings
  [1274.0, -202.5, 1284.0, -204.8],
  [1312.0, -210.8, 1322.0, -213.1],
  [1352.0, -219.8, 1362.0, -222.2],
  // Philosopher's Path stone/timber canal footbridge railings
  [3278.0, -1580.0, 3286.0, -1572.0],
  [3322.0, -1494.0, 3330.0, -1493.0],
];

/** Verified open Gion Shirakawa canal-bank cherry spots (between Shirakawa water and Shirakawa-minami-dori). */
export const SHIRAKAWA_CANAL_CHERRIES: readonly [number, number][] = [
  [1248.4, -198.9],
  [1272.2, -204.2],
  [1296.0, -209.6],
  [1319.9, -214.9],
  [1343.7, -220.2],
  [1367.5, -225.6],
  [1374.2, -229.7],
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

  // Guaranteed verified Gion Shirakawa canal-bank cherries (with ground-rooted trunks)
  for (const [x, z] of SHIRAKAWA_CANAL_CHERRIES) {
    if (isBlocked?.(x, z)) continue;
    const y = hf.height(x, z);
    if (!Number.isFinite(y)) continue;
    canopyList.push({ x, y, z, yaw: random() * Math.PI * 2, scale: 0.92 + random() * 0.26, seed: random() });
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
  const pb: PropBuilder = { positions: [], anchors: [], normals: [], colors: [], emits: [], indices: [], vOff: 0, count: 0 };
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
    addVermilionCanalRailing(pb, ax, az, bx, bz, hf, isBlocked);
  }

  const propsGeo = new THREE.BufferGeometry();
  propsGeo.setAttribute('position', new THREE.Float32BufferAttribute(pb.positions, 3));
  propsGeo.setAttribute('aAnchor', new THREE.Float32BufferAttribute(pb.anchors, 3));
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

  let activeTierIdx = Math.max(0, Math.min(TIER_BUDGETS.length - 1, Math.round(Number.isFinite(initialTier) ? initialTier : 0)));
  let userVisible = true;

  const syncVisibility = () => {
    const b = TIER_BUDGETS[activeTierIdx];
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
      const b = TIER_BUDGETS[activeTierIdx];
      const springActive = env.uSpring.value > 0.05 && env.uSnow.value < 0.72;
      canopyMesh.visible = userVisible && springActive && canopyGeo.instanceCount > 0;
      propsMesh.visible = userVisible && b.propsEnabled && pb.indices.length > 0;
    },
    setQualityTier(tier: QualityTier | number) {
      activeTierIdx = Math.max(0, Math.min(TIER_BUDGETS.length - 1, Math.round(Number.isFinite(tier) ? tier : 0)));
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
