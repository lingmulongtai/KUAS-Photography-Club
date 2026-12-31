import * as THREE from 'three';
import { CLOUD_SHADOW_GLSL, ENV_GLSL, type Env } from './env';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl';

type RGB = readonly [number, number, number];
type Vec3 = [number, number, number];
export type SeawallGroundFn = (x: number, z: number) => number;

export type SeawallQuadEmitter = (
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
  n: Vec3,
  rgb: RGB,
  em?: number,
  gl?: number,
  sf?: number,
) => void;

export interface SeawallIslandSpec {
  readonly id: 'kix1' | 'kix2' | 'ukb';
  readonly center: readonly [number, number];
  readonly ux: number;
  readonly uz: number;
  readonly rx: number;
  readonly rz: number;
  /** Closed perimeter loop in island (along, across) local metres. */
  readonly loopAC: readonly (readonly [number, number])[];
  /** High-density tetrapod segment indices (e.g. KIX 06R SW approach seawall directly under landing jets). */
  readonly heroEdges: readonly number[];
  /** Edge indices crossed by runway approach paths (use low breakwater curb within runway clearance corridor). */
  readonly approachEdges: readonly number[];
  /** Across half-width (m) around runway centerline where parapet lowers to a flush curb for approach clearance. */
  readonly approachClearHalfW: number;
  readonly deckY: number;
  readonly baseSpacingM: number;
  readonly heroSpacingM: number;
  readonly heroTiers: 2 | 3;
  readonly baseTiers: 1 | 2;
}

/**
 * Exact surveyed chamfered perimeters for KIX Island 1, KIX Island 2, and Kobe Airport (UKB)
 * verified against public/kansai/borders/ and public/kyoto/kansai/ground-3-4/5.webp to ±10 m.
 */
export const KANSAI_OFFSHORE_SEAWALLS: readonly SeawallIslandSpec[] = [
  {
    id: 'kix1',
    center: [-47055, 63937],
    ux: 0.775,
    uz: -0.632,
    rx: 0.632,
    rz: 0.775,
    // Ordered cleanly around perimeter: SW 06R seawall -> SE corner bulge -> SE mid recess -> NE corner bulge -> NE end -> NW channel edge
    loopAC: [
      [-2116, -996],
      [-2116, 244],
      [-1690, 244],
      [-1340, 162],
      [1340, 162],
      [1690, 244],
      [2232, 244],
      [2232, -996],
    ],
    // Edge 0 = SW 06R threshold seawall (directly under approach!), Edges 1..3 = SE ocean face visible all the way down final!
    heroEdges: [0, 1, 2, 3],
    approachEdges: [0, 6],
    approachClearHalfW: 185,
    deckY: 3.1,
    baseSpacingM: 12.5,
    heroSpacingM: 5.0,
    heroTiers: 3,
    baseTiers: 2,
  },
  {
    id: 'kix2',
    center: [-48967, 62538],
    ux: 0.775,
    uz: -0.632,
    rx: 0.632,
    rz: 0.775,
    loopAC: [
      [-2376, -168],
      [-2376, 462],
      [-480, 462],
      [-200, 1088],
      [2540, 1088],
      [2540, -168],
    ],
    heroEdges: [0, 1, 2],
    approachEdges: [0, 4],
    approachClearHalfW: 185,
    deckY: 3.2,
    baseSpacingM: 15.0,
    heroSpacingM: 7.2,
    heroTiers: 2,
    baseTiers: 1,
  },
  {
    id: 'ukb',
    center: [-48893, 41148],
    ux: 0.996,
    uz: -0.094,
    rx: 0.094,
    rz: 0.996,
    // Exact surveyed Kobe Airport chamfered trapezoid matching real Port Island offshore footprint (north shore at across=-915 m)
    loopAC: [
      [-1352, -310],
      [-1352, 165],
      [1440, 165],
      [1440, -140],
      [1210, -915],
      [-905, -915],
    ],
    heroEdges: [0, 1, 5],
    approachEdges: [0, 2],
    approachClearHalfW: 145,
    deckY: 2.9,
    baseSpacingM: 14.5,
    heroSpacingM: 7.2,
    heroTiers: 2,
    baseTiers: 1,
  },
];

function islandPointXZ(spec: SeawallIslandSpec, along: number, across: number): [number, number] {
  return [
    spec.center[0] + spec.ux * along + spec.rx * across,
    spec.center[1] + spec.uz * along + spec.rz * across,
  ];
}

function sampleCrownY(spec: SeawallIslandSpec, x: number, z: number, ground?: SeawallGroundFn): number {
  if (!ground) return spec.deckY;
  const g = ground(x, z);
  if (!Number.isFinite(g)) return spec.deckY;
  return Math.max(2.65, Math.min(5.2, Math.max(spec.deckY * 0.85, g + 0.35)));
}

/** Ensure world-XZ polygon outward normal always points strictly away from the island interior. */
function computeOutwardEdgeNormals(pts: readonly [number, number][]): [number, number][] {
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  const sign = area2 >= 0 ? 1 : -1;
  const out: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    out.push([(dz / len) * sign, (-dx / len) * sign]);
  }
  return out;
}

/**
 * Push a solid 3D sloped armored seawall embankment + concrete coping crown + wave-return parapet wall
 * + dark asphalt coastal perimeter service road around an offshore airport island directly into the
 * airport's batched MeshBuilder (0 extra draw calls!).
 */
export function pushArmoredSeawallEmbankment(
  emitQuad: SeawallQuadEmitter,
  spec: SeawallIslandSpec,
  surfSeawall: number,
  surfConcrete: number,
  surfSolid: number,
  ground?: SeawallGroundFn,
  surfAsphalt = 1,
) {
  const pts = spec.loopAC.map(([a, c]) => islandPointXZ(spec, a, c));
  const outN = computeOutwardEdgeNormals(pts);
  const n = pts.length;
  const approachSet = new Set(spec.approachEdges);

  const cornerDir: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const prevN = outN[(i + n - 1) % n];
    const nextN = outN[i];
    const sx = prevN[0] + nextN[0];
    const sz = prevN[1] + nextN[1];
    const dot = Math.max(0.45, prevN[0] * nextN[0] + prevN[1] * nextN[1]);
    const sl = Math.hypot(sx, sz) || 1;
    const scale = Math.min(1.65, 1 / Math.sqrt(0.5 * (1 + dot)));
    cornerDir.push([(sx / sl) * scale, (sz / sl) * scale]);
  }

  const ySea = -2.6;
  const yMid = 1.45;

  // Calibrated physically based linear albedos: dark wet basalt riprap, weathered marine concrete & crisp dark asphalt perimeter ring road
  const riprapWet: RGB = [0.036, 0.040, 0.046];
  const riprapDry: RGB = [0.095, 0.102, 0.110];
  const copingCol: RGB = [0.22, 0.235, 0.25];
  const parapetCol: RGB = [0.26, 0.28, 0.30];
  const parapetCap: RGB = [0.33, 0.35, 0.37];
  const ringRoadCol: RGB = [0.068, 0.072, 0.080];

  const emitOriented = (p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, desiredN: Vec3, rgb: RGB, sf: number) => {
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    const dot = cx * desiredN[0] + cy * desiredN[1] + cz * desiredN[2];
    if (dot >= 0) {
      emitQuad(p0, p1, p2, p3, desiredN, rgb, 0, 0, sf);
    } else {
      emitQuad(p0, p3, p2, p1, desiredN, rgb, 0, 0, sf);
    }
  };

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = pts[i];
    const b = pts[j];
    const acA = spec.loopAC[i];
    const acB = spec.loopAC[j];
    const nx = outN[i][0];
    const nz = outN[i][1];
    const edgeLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const segs = Math.max(1, Math.ceil(edgeLen / 180));
    const isApproachEdge = approachSet.has(i);

    const sampleEdgePt = (t: number, distOut: number, y: number): Vec3 => {
      const d0x = cornerDir[i][0] * distOut;
      const d0z = cornerDir[i][1] * distOut;
      const d1x = cornerDir[j][0] * distOut;
      const d1z = cornerDir[j][1] * distOut;
      const x = (a[0] + d0x) * (1 - t) + (b[0] + d1x) * t;
      const z = (a[1] + d0z) * (1 - t) + (b[1] + d1z) * t;
      return [x, y, z];
    };

    const crownAt = (t: number): number => {
      const px = a[0] * (1 - t) + b[0] * t;
      const pz = a[1] * (1 - t) + b[1] * t;
      return sampleCrownY(spec, px, pz, ground);
    };

    const parapetHAt = (t: number): number => {
      if (!isApproachEdge) return 1.25;
      const across = acA[1] * (1 - t) + acB[1] * t;
      return Math.abs(across) <= spec.approachClearHalfW ? 0.35 : 1.20;
    };

    const slopeLowNLen = Math.hypot(nx * 0.44, 0.90, nz * 0.44);
    const slopeLowN: Vec3 = [(nx * 0.44) / slopeLowNLen, 0.90 / slopeLowNLen, (nz * 0.44) / slopeLowNLen];
    const slopeHiNLen = Math.hypot(nx * 0.50, 0.87, nz * 0.50);
    const slopeHiN: Vec3 = [(nx * 0.50) / slopeHiNLen, 0.87 / slopeHiNLen, (nz * 0.50) / slopeHiNLen];

    for (let s = 0; s < segs; s++) {
      const t0 = s / segs;
      const t1 = (s + 1) / segs;
      const yC0 = crownAt(t0);
      const yC1 = crownAt(t1);
      const yP0 = yC0 + parapetHAt(t0);
      const yP1 = yC1 + parapetHAt(t1);

      // 1. Lower wet tidal riprap slope descending cleanly below Osaka Bay (distOut +17 m -> +6.8 m)
      emitOriented(
        sampleEdgePt(t0, 17.0, ySea),
        sampleEdgePt(t1, 17.0, ySea),
        sampleEdgePt(t1, 6.8, yMid),
        sampleEdgePt(t0, 6.8, yMid),
        slopeLowN,
        riprapWet,
        surfSeawall,
      );

      // 2. Upper dry stone armor revetment slope (distOut +6.8 m -> +0.2 m)
      emitOriented(
        sampleEdgePt(t0, 6.8, yMid),
        sampleEdgePt(t1, 6.8, yMid),
        sampleEdgePt(t1, 0.2, yC1),
        sampleEdgePt(t0, 0.2, yC0),
        slopeHiN,
        riprapDry,
        surfSeawall,
      );

      // 3. Concrete seawall coping promenade (distOut +0.2 m -> -7.5 m)
      emitOriented(
        sampleEdgePt(t0, 0.2, yC0),
        sampleEdgePt(t1, 0.2, yC1),
        sampleEdgePt(t1, -7.5, yC1),
        sampleEdgePt(t0, -7.5, yC0),
        [0, 1, 0],
        copingCol,
        surfConcrete,
      );

      // 4. Plowed dark asphalt airport perimeter security ring road inside the seawall coping (-7.5 m -> -16.5 m)
      emitOriented(
        sampleEdgePt(t0, -7.5, yC0 - 0.04),
        sampleEdgePt(t1, -7.5, yC1 - 0.04),
        sampleEdgePt(t1, -16.5, yC1 - 0.08),
        sampleEdgePt(t0, -16.5, yC0 - 0.08),
        [0, 1, 0],
        ringRoadCol,
        surfAsphalt,
      );

      // 5. Vertical concrete wave-return parapet wall (low curb at runway ends, 1.25 m seawall parapet elsewhere)
      emitOriented(
        sampleEdgePt(t0, 0.0, yC0),
        sampleEdgePt(t1, 0.0, yC1),
        sampleEdgePt(t1, 0.0, yP1),
        sampleEdgePt(t0, 0.0, yP0),
        [nx, 0, nz],
        parapetCol,
        surfConcrete,
      );
      emitOriented(
        sampleEdgePt(t0, -1.4, yP0),
        sampleEdgePt(t1, -1.4, yP1),
        sampleEdgePt(t1, -1.4, yC1),
        sampleEdgePt(t0, -1.4, yC0),
        [-nx, 0, -nz],
        parapetCol,
        surfConcrete,
      );
      emitOriented(
        sampleEdgePt(t0, 0.0, yP0),
        sampleEdgePt(t1, 0.0, yP1),
        sampleEdgePt(t1, -1.4, yP1),
        sampleEdgePt(t0, -1.4, yP0),
        [0, 1, 0],
        parapetCap,
        surfSolid,
      );
    }
  }
}

/**
 * Authentic 4-legged 3D concrete Tetrapod (消波ブロック) BufferGeometry:
 * 4 symmetrically splayed tapered pentagonal frustum legs radiating along a regular tetrahedron
 * (60 triangles total per block, smooth per-vertex normals + crotch AO attribute aAo).
 */
export function createTetrapodGeometry(): THREE.BufferGeometry {
  const s2 = Math.SQRT2;
  const s6 = Math.sqrt(6);
  const legDirs: readonly [number, number, number][] = [
    [0, 1, 0],
    [0, -1 / 3, (2 * s2) / 3],
    [s6 / 3, -1 / 3, -s2 / 3],
    [-s6 / 3, -1 / 3, -s2 / 3],
  ];

  const SIDES = 5;
  const rBase = 0.45;
  const rTip = 0.25;
  const legLen = 1.15;
  const startOff = 0.15;

  const pos: number[] = [];
  const nrm: number[] = [];
  const ao: number[] = [];

  const pushTri = (a: Vec3, b: Vec3, c: Vec3, na: Vec3, nb: Vec3, nc: Vec3, aoA: number, aoB: number, aoC: number) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    nrm.push(na[0], na[1], na[2], nb[0], nb[1], nb[2], nc[0], nc[1], nc[2]);
    ao.push(aoA, aoB, aoC);
  };

  for (const dir of legDirs) {
    const dx = dir[0], dy = dir[1], dz = dir[2];
    const ref: Vec3 = Math.abs(dy) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let ux = ref[1] * dz - ref[2] * dy;
    let uy = ref[2] * dx - ref[0] * dz;
    let uz = ref[0] * dy - ref[1] * dx;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    const vx = dy * uz - dz * uy;
    const vy = dz * ux - dx * uz;
    const vz = dx * uy - dy * ux;

    const ring0: Vec3[] = [];
    const ring1: Vec3[] = [];
    const ringN: Vec3[] = [];
    for (let s = 0; s < SIDES; s++) {
      const ang = (s / SIDES) * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const rx = ux * ca + vx * sa;
      const ry = uy * ca + vy * sa;
      const rz = uz * ca + vz * sa;
      ring0.push([dx * startOff + rx * rBase, dy * startOff + ry * rBase, dz * startOff + rz * rBase]);
      ring1.push([dx * legLen + rx * rTip, dy * legLen + ry * rTip, dz * legLen + rz * rTip]);
      const tilt = (rBase - rTip) / (legLen - startOff);
      const nx = rx + dx * tilt;
      const ny = ry + dy * tilt;
      const nz = rz + dz * tilt;
      const nl = Math.hypot(nx, ny, nz) || 1;
      ringN.push([nx / nl, ny / nl, nz / nl]);
    }
    const tipCenter: Vec3 = [dx * (legLen + 0.06), dy * (legLen + 0.06), dz * (legLen + 0.06)];
    const tipN: Vec3 = [dx, dy, dz];

    for (let s = 0; s < SIDES; s++) {
      const sNext = (s + 1) % SIDES;
      const a0 = ring0[s], b0 = ring0[sNext], a1 = ring1[s], b1 = ring1[sNext];
      const na = ringN[s], nb = ringN[sNext];
      const e1x = b0[0] - a0[0], e1y = b0[1] - a0[1], e1z = b0[2] - a0[2];
      const e2x = a1[0] - a0[0], e2y = a1[1] - a0[1], e2z = a1[2] - a0[2];
      const cx = e1y * e2z - e1z * e2y;
      const cy = e1z * e2x - e1x * e2z;
      const cz = e1x * e2y - e1y * e2x;
      if (cx * na[0] + cy * na[1] + cz * na[2] >= 0) {
        pushTri(a0, b0, b1, na, nb, nb, 0.36, 0.36, 1.0);
        pushTri(a0, b1, a1, na, nb, na, 0.36, 1.0, 1.0);
        pushTri(a1, b1, tipCenter, tipN, tipN, tipN, 0.96, 0.96, 1.0);
      } else {
        pushTri(a0, b1, b0, na, nb, nb, 0.36, 1.0, 0.36);
        pushTri(a0, a1, b1, na, na, nb, 0.36, 1.0, 1.0);
        pushTri(a1, tipCenter, b1, tipN, tipN, tipN, 0.96, 1.0, 0.96);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute('aAo', new THREE.Float32BufferAttribute(ao, 1));
  geo.computeBoundingSphere();
  return geo;
}

export interface TetrapodPlacement {
  readonly islandId: 'kix1' | 'kix2' | 'ukb';
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly scale: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
  readonly tone: number;
}

function hash01(seed: number): number {
  let h = (seed * 374761393) | 0;
  h = ((h ^ (h >>> 13)) * 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Compute multi-tier interlocked 3D tetrapod placements hugging the exact surveyed seawalls of
 * KIX Island 1, KIX Island 2, and Kobe Airport (with bold 3-row 25-50t armor reefs along KIX 06R final!).
 */
export function buildKansaiTetrapodPlacements(
  specs: readonly SeawallIslandSpec[] = KANSAI_OFFSHORE_SEAWALLS,
  ground?: SeawallGroundFn,
): TetrapodPlacement[] {
  const out: TetrapodPlacement[] = [];
  let seed = 1701;

  for (const spec of specs) {
    const pts = spec.loopAC.map(([a, c]) => islandPointXZ(spec, a, c));
    const outN = computeOutwardEdgeNormals(pts);
    const heroSet = new Set(spec.heroEdges);

    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const nx = outN[i][0];
      const nz = outN[i][1];
      const edgeLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (edgeLen < 10) continue;
      const isHero = heroSet.has(i);
      const step = isHero ? spec.heroSpacingM : spec.baseSpacingM;
      const count = Math.max(2, Math.floor(edgeLen / step));
      const tierCount = isHero ? spec.heroTiers : spec.baseTiers;

      const tiers =
        tierCount === 3
          ? [
              { distOut: 17.8, baseY: 0.50, scaleLo: 2.8, scaleHi: 3.9 },
              { distOut: 11.4, baseY: 1.55, scaleLo: 2.4, scaleHi: 3.4 },
              { distOut: 5.4, baseY: 2.40, scaleLo: 2.1, scaleHi: 3.0 },
            ]
          : tierCount === 2
            ? [
                { distOut: 14.5, baseY: 0.70, scaleLo: 2.6, scaleHi: 3.6 },
                { distOut: 6.6, baseY: 2.10, scaleLo: 2.2, scaleHi: 3.1 },
              ]
            : [{ distOut: 11.0, baseY: 1.20, scaleLo: 2.5, scaleHi: 3.5 }];

      for (let tIdx = 0; tIdx < tiers.length; tIdx++) {
        const tier = tiers[tIdx];
        for (let k = 0; k < count; k++) {
          seed++;
          const jitterAlong = (hash01(seed * 3 + 1) - 0.5) * 0.48;
          const u = Math.max(0.008, Math.min(0.992, (k + 0.5 + jitterAlong) / count));
          const jitterOut = (hash01(seed * 3 + 2) - 0.5) * 3.4;
          const edgeX = a[0] + (b[0] - a[0]) * u;
          const edgeZ = a[1] + (b[1] - a[1]) * u;
          const px = edgeX + nx * (tier.distOut + jitterOut);
          const pz = edgeZ + nz * (tier.distOut + jitterOut);
          const scale = tier.scaleLo + hash01(seed * 3 + 3) * (tier.scaleHi - tier.scaleLo);
          const crownY = sampleCrownY(spec, edgeX, edgeZ, ground);
          const clampedBaseY = Math.min(tier.baseY, crownY - 0.35);
          const py = clampedBaseY + (hash01(seed * 5 + 7) - 0.5) * 0.52;
          out.push({
            islandId: spec.id,
            x: px,
            y: py,
            z: pz,
            scale,
            rx: (hash01(seed * 7 + 11) - 0.5) * 1.22,
            ry: hash01(seed * 7 + 13) * Math.PI * 2,
            rz: (hash01(seed * 7 + 17) - 0.5) * 1.22,
            tone: 0.68 + hash01(seed * 7 + 19) * 0.52,
          });
        }
      }
    }
  }
  return out;
}

function createTetrapodMaterial(env: Env): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: env,
    vertexShader: /* glsl */ `
      attribute float aAo;
      attribute float aInstTone;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying float vAo;
      varying float vTone;
      void main() {
        vec4 instPos = instanceMatrix * vec4(position, 1.0);
        vec4 wp = modelMatrix * instPos;
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * (mat3(instanceMatrix) * normal));
        vAo = aAo;
        vTone = aInstTone;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${CLOUD_SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying float vAo;
      varying float vTone;
      void main() {
        vec3 n = normalize(vNormal);
        // Physically calibrated salt-weathered coastal concrete with high-contrast dark crotch AO
        float grain = .84 + .32 * vnoise(vWorld.xz * .65 + vWorld.y * 1.4);
        vec3 dryConcrete = vec3(.21, .225, .24) * vTone * grain;
        // Dark wet tidal basalt/barnacle splash zone right where Osaka Bay swells wash the lower legs
        float wetTide = 1. - smoothstep(.40, 1.85, vWorld.y);
        vec3 col = mix(dryConcrete, dryConcrete * vec3(.24, .27, .31), wetTide * .88);
        col *= mix(.38, 1.06, clamp(vAo, 0., 1.));

        // Crisp winter snow dusting ONLY on top-facing upper arms well above salt spray so the dark jagged reef pops from 3 km!
        float effSnow = uSnow * uSnowLatScale;
        float snowCap = 0.;
        if (effSnow > .005) {
          float aboveSplash = smoothstep(1.60, 2.65, vWorld.y);
          float topFace = smoothstep(.48, .86, n.y);
          snowCap = clamp(effSnow * aboveSplash * topFace * (.70 + .35 * vnoise(vWorld.xz * .35)), 0., .74);
          col = snowMixAlbedo(col, vWorld, snowCap);
        }

        // Animated white surf-foam collar at sea level where Osaka Bay waves break against the concrete legs
        float foamBand = (1. - smoothstep(.05, .68, vWorld.y)) * smoothstep(-.35, .08, vWorld.y);
        float foamPat = smoothstep(.40, .80, vnoise(vWorld.xz * .48 + vec2(uTime * .28, -uTime * .22)));
        col = mix(col, vec3(.80, .85, .90), foamBand * foamPat * .62);

        float sh = cloudShadow(vWorld);
        vec3 lit = shade(col, n, vWorld, sh);
        if (snowCap > .01) lit = applySnowShading(lit, n, vWorld, sh, snowCap);

        // Wet sea-spray specular glint on tidal lower legs
        if (wetTide > .05) {
          vec3 vDir = normalize(cameraPosition - vWorld);
          vec3 hVec = normalize(uSunDir + vDir);
          float wetSpec = pow(max(dot(n, hVec), 0.), 40.) * smoothstep(.01, .25, uSunDir.y) * sh * .38;
          vec3 rDir = reflect(-vDir, n);
          rDir.y = max(rDir.y, .02);
          float fres = (.05 + .28 * pow(1. - clamp(dot(vDir, n), 0., 1.), 3.4)) * wetTide;
          lit += (reflectSkyAndClouds(normalize(rDir), vWorld, .22) * fres * .58 + uSunLight * wetSpec * wetTide);
        }
        gl_FragColor = vec4(applyValleyMist(applyHaze(lit, vec3(0.), vWorld), vWorld), 1.);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'airport-tetrapod-v1';
  return mat;
}

function buildClusterInstancedMesh(
  name: string,
  baseGeo: THREE.BufferGeometry,
  mat: THREE.ShaderMaterial,
  items: readonly TetrapodPlacement[],
): THREE.InstancedMesh {
  const geo = baseGeo.clone();
  const tones = new Float32Array(items.length);
  for (let i = 0; i < items.length; i++) tones[i] = items[i].tone;
  geo.setAttribute('aInstTone', new THREE.InstancedBufferAttribute(tones, 1));

  const mesh = new THREE.InstancedMesh(geo, mat, items.length);
  mesh.name = name;
  const dummy = new THREE.Object3D();
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < items.length; i++) {
    const p = items[i];
    dummy.position.set(p.x, p.y, p.z);
    dummy.rotation.set(p.rx, p.ry, p.rz);
    dummy.scale.setScalar(p.scale);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  mesh.instanceMatrix.needsUpdate = true;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const rad = Math.hypot((maxX - minX) * 0.5, (maxZ - minZ) * 0.5) + 32;
  mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, 2, cz), rad);
  mesh.frustumCulled = true;
  return mesh;
}

/**
 * Tightly frustum-culled InstancedMesh reef group rendering thousands of 3D 4-legged concrete Tetrapods
 * around KIX Island 1 & 2 (1 draw call) and Kobe Airport (1 draw call), sharing 1 ShaderMaterial so
 * Kyoto views and out-of-frustum airports cull at 0 GPU cost!
 */
export function buildKansaiTetrapodReefMesh(env: Env, ground?: SeawallGroundFn): THREE.Group {
  const placements = buildKansaiTetrapodPlacements(KANSAI_OFFSHORE_SEAWALLS, ground);
  const kixItems = placements.filter((p) => p.islandId === 'kix1' || p.islandId === 'kix2');
  const ukbItems = placements.filter((p) => p.islandId === 'ukb');

  const baseGeo = createTetrapodGeometry();
  const mat = createTetrapodMaterial(env);
  const reefGroup = new THREE.Group();
  reefGroup.name = 'kansai-airports-tetrapods';
  if (kixItems.length > 0) {
    reefGroup.add(buildClusterInstancedMesh('kansai-airports-tetrapods-kix', baseGeo, mat, kixItems));
  }
  if (ukbItems.length > 0) {
    reefGroup.add(buildClusterInstancedMesh('kansai-airports-tetrapods-ukb', baseGeo, mat, ukbItems));
  }
  baseGeo.dispose();
  return reefGroup;
}
