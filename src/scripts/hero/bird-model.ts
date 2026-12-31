import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ENV_GLSL, type Env } from './env';
import { M_PER_DEG_LAT, M_PER_DEG_LON, fromLocal } from './geo';
import { KANSAI_BLEND_BAND_M, KANSAI_CORE_BOX, distOutsideBox, tileMetresPerDegree } from './render-origin';
import { EAGLE_PERCH_HEIGHT, computeWingtipTrailIntensity, type BirdFlightState } from './bird-flight';

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

function resolveRenderScale(
  wx: number,
  wz: number,
  scaleX?: number,
  scaleZ?: number,
): { sx: number; sy: number } {
  if (Number.isFinite(scaleX) && Number.isFinite(scaleZ) && (scaleX as number) > 0 && (scaleZ as number) > 0) {
    return { sx: scaleX as number, sy: scaleZ as number };
  }
  const dist = distOutsideBox(wx, wz, KANSAI_CORE_BOX);
  if (dist === 0) return { sx: 1, sy: 1 };
  const t = clamp(dist / KANSAI_BLEND_BAND_M, 0, 1);
  const blend = t * t * (3 - 2 * t);
  const { lat } = fromLocal(wx, wz);
  const [mx, my] = tileMetresPerDegree(lat);
  return {
    sx: 1 + (mx / M_PER_DEG_LON - 1) * blend,
    sy: 1 + (my / M_PER_DEG_LAT - 1) * blend,
  };
}

type RGB = readonly [number, number, number];

// Golden Eagle (イヌワシ) plumage palette (calibrated linear RGB for ENV_GLSL HDR sunlight)
const UMBER_DEEP: RGB = [0.045, 0.032, 0.022];
const UMBER_DARK: RGB = [0.078, 0.052, 0.034];
const UMBER_MANTLE: RGB = [0.125, 0.084, 0.052];
const CHESTNUT: RGB = [0.185, 0.122, 0.070];
const GOLDEN_NAPE: RGB = [0.42, 0.29, 0.11];
const GOLDEN_CROWN: RGB = [0.34, 0.23, 0.095];
const BUFF_UNDER: RGB = [0.22, 0.16, 0.105];
const TAIL_BASE: RGB = [0.30, 0.25, 0.19];
const BEAK_HORN: RGB = [0.075, 0.082, 0.095];
const CERE_GOLD: RGB = [0.64, 0.46, 0.08];
const EYE_AMBER: RGB = [0.68, 0.40, 0.06];
const EYE_PUPIL: RGB = [0.015, 0.015, 0.02];
const FOOT_GOLD: RGB = [0.54, 0.39, 0.09];
const TALON_DARK: RGB = [0.030, 0.030, 0.035];

// Bone indices matching uBones[8]
const BONE_BODY = 0;
const BONE_HEAD = 1;
const BONE_L_INNER = 2;
const BONE_L_OUTER = 3;
const BONE_R_INNER = 4;
const BONE_R_OUTER = 5;
const BONE_TAIL = 6;
const BONE_LEGS = 7;
const BONE_COUNT = 8;

// Bind-pose joint pivots (in eagle local space: -Z forward, +Y up, +X right)
const PIVOT_HEAD = new THREE.Vector3(0, 0.085, -0.50);
const PIVOT_L_SHLD = new THREE.Vector3(-0.14, 0.065, -0.09);
const PIVOT_L_WRST = new THREE.Vector3(-0.76, 0.095, -0.10);
const PIVOT_R_SHLD = new THREE.Vector3(0.14, 0.065, -0.09);
const PIVOT_R_WRST = new THREE.Vector3(0.76, 0.095, -0.10);
const PIVOT_TAIL = new THREE.Vector3(0, 0.035, 0.44);
const PIVOT_LEGS = new THREE.Vector3(0, -0.105, 0.04);

// Feather shader classes stored in aFeat.z
const FEAT_BODY = 0;
const FEAT_PRIMARY = 1;
const FEAT_TAIL = 2;
const FEAT_NAPE = 3;
const FEAT_BEAK = 4;
const FEAT_WING = 5;
const FEAT_TALON = 6;

interface MeshAccum {
  pos: number[];
  col: number[];
  bone: number[];
  wgt: number[];
  feat: number[];
}

function makeAccum(): MeshAccum {
  return { pos: [], col: [], bone: [], wgt: [], feat: [] };
}

function pushVertex(
  acc: MeshAccum,
  p: readonly [number, number, number],
  rgb: RGB,
  b0: number,
  b1: number,
  w0: number,
  u: number,
  v: number,
  kind: number,
  param: number,
) {
  acc.pos.push(p[0], p[1], p[2]);
  acc.col.push(rgb[0], rgb[1], rgb[2]);
  acc.bone.push(b0, b1);
  acc.wgt.push(w0, 1 - w0);
  acc.feat.push(u, v, kind, param);
}

function finalizePart(acc: MeshAccum): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(acc.pos, 3));
  geo.setAttribute('aColor', new THREE.Float32BufferAttribute(acc.col, 3));
  geo.setAttribute('aBone', new THREE.Float32BufferAttribute(acc.bone, 2));
  geo.setAttribute('aWeight', new THREE.Float32BufferAttribute(acc.wgt, 2));
  geo.setAttribute('aFeat', new THREE.Float32BufferAttribute(acc.feat, 4));
  geo.computeVertexNormals();
  return geo;
}

function paintPrimitive(
  raw: THREE.BufferGeometry,
  rgb: RGB,
  b0: number,
  kind: number,
  b1 = b0,
  w0 = 1,
  param = 0,
): THREE.BufferGeometry {
  const geo = raw.index ? raw.toNonIndexed() : raw;
  if (geo !== raw) raw.dispose();
  if (geo.getAttribute('uv')) geo.deleteAttribute('uv');
  const posAttr = geo.getAttribute('position');
  const n = posAttr.count;
  const col = new Float32Array(n * 3);
  const bone = new Float32Array(n * 2);
  const wgt = new Float32Array(n * 2);
  const feat = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    col[i * 3] = rgb[0];
    col[i * 3 + 1] = rgb[1];
    col[i * 3 + 2] = rgb[2];
    bone[i * 2] = b0;
    bone[i * 2 + 1] = b1;
    wgt[i * 2] = w0;
    wgt[i * 2 + 1] = 1 - w0;
    feat[i * 4] = (posAttr.getX(i) + 1) * 0.5;
    feat[i * 4 + 1] = (posAttr.getZ(i) + 1) * 0.5;
    feat[i * 4 + 2] = kind;
    feat[i * 4 + 3] = param;
  }
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aBone', new THREE.BufferAttribute(bone, 2));
  geo.setAttribute('aWeight', new THREE.BufferAttribute(wgt, 2));
  geo.setAttribute('aFeat', new THREE.BufferAttribute(feat, 4));
  geo.computeVertexNormals();
  return geo;
}

/** Loft a muscular golden-eagle torso from neck collar to rump with dorsal/chestnut/ventral plumage shading. */
function buildEagleTorso(): THREE.BufferGeometry {
  // [z, halfWidth, halfHeight, yCenter, neckBlend]
  const stations: [number, number, number, number, number][] = [
    [-0.56, 0.088, 0.082, 0.078, 0.72],
    [-0.44, 0.132, 0.125, 0.056, 0.35],
    [-0.28, 0.185, 0.168, 0.025, 0.0],
    [-0.10, 0.205, 0.180, 0.004, 0.0],
    [0.08, 0.188, 0.162, 0.002, 0.0],
    [0.24, 0.145, 0.124, 0.012, 0.0],
    [0.38, 0.095, 0.078, 0.024, 0.0],
    [0.50, 0.052, 0.042, 0.032, 0.0],
    [0.58, 0.018, 0.016, 0.034, 0.0],
  ];
  const segs = 14;
  const acc = makeAccum();

  interface RingPt {
    p: [number, number, number];
    sa: number;
    u: number;
    v: number;
    neckW: number;
  }
  const rings: RingPt[][] = stations.map(([z, rx, ry, yc, neckW], si) => {
    const v = si / (stations.length - 1);
    const pts: RingPt[] = [];
    for (let k = 0; k < segs; k++) {
      const a = (k / segs) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      // Slight raptor keel fullness along lower breast
      const keel = sa < -0.2 ? (1 + (-sa - 0.2) * 0.14) : 1;
      pts.push({
        p: [ca * rx, yc + sa * ry * keel, z],
        sa,
        u: k / segs,
        v,
        neckW,
      });
    }
    return pts;
  });

  const colorAt = (sa: number, z: number): { rgb: RGB; kind: number } => {
    if (z < -0.34 && sa > 0.12) return { rgb: GOLDEN_NAPE, kind: FEAT_NAPE };
    if (z < -0.22 && sa > 0.25) return { rgb: CHESTNUT, kind: FEAT_BODY };
    if (sa > 0.22) return { rgb: UMBER_MANTLE, kind: FEAT_BODY };
    if (sa > -0.18) return { rgb: CHESTNUT, kind: FEAT_BODY };
    return { rgb: z > 0.28 ? BUFF_UNDER : UMBER_DARK, kind: FEAT_BODY };
  };

  for (let i = 0; i < rings.length - 1; i++) {
    const r0 = rings[i];
    const r1 = rings[i + 1];
    const zMid = 0.5 * (stations[i][0] + stations[i + 1][0]);
    for (let k = 0; k < segs; k++) {
      const kn = (k + 1) % segs;
      const a0 = r0[k], a1 = r0[kn], b0 = r1[k], b1 = r1[kn];
      const saAvg = 0.25 * (a0.sa + a1.sa + b0.sa + b1.sa);
      const { rgb, kind } = colorAt(saAvg, zMid);
      for (const pt of [a0, a1, b1, a0, b1, b0]) {
        const b1Idx = pt.neckW > 0.01 ? BONE_HEAD : BONE_BODY;
        pushVertex(acc, pt.p, rgb, BONE_BODY, b1Idx, 1 - pt.neckW, pt.u, pt.v, kind, 0);
      }
    }
  }
  return finalizePart(acc);
}

/** Build sculpted Golden Eagle head: golden hackles, proud supraorbital brow, yellow cere, hooked beak, amber eyes. */
function buildEagleHead(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const px = PIVOT_HEAD.x, py = PIVOT_HEAD.y, pz = PIVOT_HEAD.z;

  // Feathered golden nape ruff connecting smoothly into neck
  const nape = new THREE.SphereGeometry(0.105, 12, 8);
  nape.scale(0.95, 0.92, 1.35);
  nape.translate(px, py + 0.015, pz - 0.04);
  parts.push(paintPrimitive(nape, GOLDEN_NAPE, BONE_HEAD, FEAT_NAPE));

  // Main cranium with golden crown
  const skull = new THREE.SphereGeometry(0.095, 12, 8);
  skull.scale(0.86, 0.84, 1.32);
  skull.translate(px, py + 0.035, pz - 0.135);
  parts.push(paintPrimitive(skull, GOLDEN_CROWN, BONE_HEAD, FEAT_NAPE));

  // Darker facial mask around cheeks & chin
  const face = new THREE.SphereGeometry(0.076, 10, 6);
  face.scale(0.84, 0.72, 1.05);
  face.translate(px, py + 0.018, pz - 0.195);
  parts.push(paintPrimitive(face, UMBER_DARK, BONE_HEAD, FEAT_BODY));

  // Characteristic fierce raptor supraorbital brow ridges above each eye
  for (const side of [-1, 1]) {
    const brow = new THREE.BoxGeometry(0.032, 0.018, 0.078);
    brow.rotateZ(side * -0.22);
    brow.rotateY(side * 0.14);
    brow.translate(px + side * 0.062, py + 0.060, pz - 0.188);
    parts.push(paintPrimitive(brow, GOLDEN_CROWN, BONE_HEAD, FEAT_NAPE));

    // Piercing golden-amber eye & jet-black pupil
    const iris = new THREE.SphereGeometry(0.021, 8, 6);
    iris.translate(px + side * 0.064, py + 0.042, pz - 0.188);
    parts.push(paintPrimitive(iris, EYE_AMBER, BONE_HEAD, FEAT_BEAK));

    const pupil = new THREE.SphereGeometry(0.013, 6, 6);
    pupil.translate(px + side * 0.074, py + 0.042, pz - 0.195);
    parts.push(paintPrimitive(pupil, EYE_PUPIL, BONE_HEAD, FEAT_BEAK));
  }

  // Vivid yellow cere (base of eagle beak)
  const cere = new THREE.CylinderGeometry(0.032, 0.046, 0.062, 8);
  cere.rotateX(-Math.PI / 2 - 0.06);
  cere.scale(0.84, 0.92, 1);
  cere.translate(px, py + 0.026, pz - 0.258);
  parts.push(paintPrimitive(cere, CERE_GOLD, BONE_HEAD, FEAT_BEAK));

  // Strongly hooked upper raptor culmen (2 segments: straight bridge + curved hook tip)
  const beakMid = new THREE.CylinderGeometry(0.022, 0.034, 0.095, 8);
  beakMid.rotateX(-Math.PI / 2 - 0.14);
  beakMid.scale(0.76, 0.92, 1);
  beakMid.translate(px, py + 0.016, pz - 0.318);
  parts.push(paintPrimitive(beakMid, BEAK_HORN, BONE_HEAD, FEAT_BEAK));

  const beakHook = new THREE.ConeGeometry(0.022, 0.092, 7);
  beakHook.rotateX(-Math.PI / 2 - 0.68);
  beakHook.scale(0.68, 0.88, 1);
  beakHook.translate(px, py - 0.014, pz - 0.372);
  parts.push(paintPrimitive(beakHook, BEAK_HORN, BONE_HEAD, FEAT_BEAK));

  // Lower mandible
  const jaw = new THREE.ConeGeometry(0.024, 0.088, 6);
  jaw.rotateX(-Math.PI / 2 + 0.06);
  jaw.scale(0.74, 0.56, 1);
  jaw.translate(px, py - 0.002, pz - 0.300);
  parts.push(paintPrimitive(jaw, BEAK_HORN, BONE_HEAD, FEAT_BEAK));

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

interface WingStation {
  x: number;
  y: number;
  zLead: number;
  zTrail: number;
  thick: number;
  topCol: RGB;
  botCol: RGB;
  b0: number;
  b1: number;
  w0: number;
  spanU: number;
}

/** Loft a cambered soaring eagle wing with smooth joint weight blending & feathered trailing profile. */
function buildWingLoft(stations: WingStation[], side: -1 | 1): THREE.BufferGeometry {
  // 10-point thick cambered avian soaring airfoil [chordFrac 0..1, thicknessFrac, isTop]
  const profile: [number, number, boolean][] = [
    [0.0, 0.02, true],
    [0.10, 0.54, true],
    [0.28, 0.72, true],
    [0.54, 0.52, true],
    [0.80, 0.24, true],
    [1.0, -0.02, false],
    [0.78, -0.08, false],
    [0.50, -0.14, false],
    [0.24, -0.22, false],
    [0.08, -0.16, false],
  ];
  const m = profile.length;
  const acc = makeAccum();

  interface WingPt {
    p: [number, number, number];
    rgb: RGB;
    b0: number;
    b1: number;
    w0: number;
    u: number;
    v: number;
  }

  const rings: WingPt[][] = stations.map((s) => {
    const chord = s.zTrail - s.zLead;
    return profile.map(([vFrac, thFrac, isTop]) => ({
      p: [s.x, s.y + thFrac * s.thick, s.zLead + vFrac * chord],
      rgb: isTop ? s.topCol : s.botCol,
      b0: s.b0,
      b1: s.b1,
      w0: s.w0,
      u: s.spanU,
      v: vFrac,
    }));
  });

  const pushTri = (a: WingPt, b: WingPt, c: WingPt) => {
    pushVertex(acc, a.p, a.rgb, a.b0, a.b1, a.w0, a.u, a.v, FEAT_WING, side);
    pushVertex(acc, b.p, b.rgb, b.b0, b.b1, b.w0, b.u, b.v, FEAT_WING, side);
    pushVertex(acc, c.p, c.rgb, c.b0, c.b1, c.w0, c.u, c.v, FEAT_WING, side);
  };

  for (let i = 0; i < rings.length - 1; i++) {
    const r0 = rings[i];
    const r1 = rings[i + 1];
    const flip = stations[i + 1].x < stations[i].x;
    for (let k = 0; k < m; k++) {
      const kn = (k + 1) % m;
      if (flip) {
        pushTri(r0[k], r1[k], r1[kn]);
        pushTri(r0[k], r1[kn], r0[kn]);
      } else {
        pushTri(r0[k], r1[kn], r1[k]);
        pushTri(r0[k], r0[kn], r1[kn]);
      }
    }
  }

  // Cap outer wingtip cleanly
  const tip = rings[rings.length - 1];
  const flipTip = stations[stations.length - 1].x < stations[0].x;
  for (let k = 1; k < m - 1; k++) {
    if (flipTip) pushTri(tip[0], tip[k], tip[k + 1]);
    else pushTri(tip[0], tip[k + 1], tip[k]);
  }
  return finalizePart(acc);
}

/**
 * Build 6 distinct individually sculpted, slotted primary flight feathers ("eagle fingers")
 * attached to the outer hand bone, with parametric coordinates for real-time splay & upturned tip curl!
 */
function buildPrimaryFingers(side: -1 | 1): THREE.BufferGeometry {
  const acc = makeAccum();
  const outerBone = side === -1 ? BONE_L_OUTER : BONE_R_OUTER;

  // 6 slotted primary fingers from leading-edge outer finger (idx 0) to trailing-edge inner primary (idx 5)
  const fingers: {
    baseX: number;
    baseY: number;
    baseZ: number;
    len: number;
    sweepAngle: number; // angle backward in XZ from pure +-X
    width: number;
    upCurl: number;
    idx: number;
  }[] = [
    { baseX: 1.04, baseY: 0.088, baseZ: -0.05, len: 0.42, sweepAngle: 0.14, width: 0.056, upCurl: 0.115, idx: 0 },
    { baseX: 1.07, baseY: 0.084, baseZ: 0.02, len: 0.46, sweepAngle: 0.25, width: 0.060, upCurl: 0.102, idx: 1 },
    { baseX: 1.05, baseY: 0.078, baseZ: 0.09, len: 0.45, sweepAngle: 0.38, width: 0.060, upCurl: 0.086, idx: 2 },
    { baseX: 1.01, baseY: 0.070, baseZ: 0.16, len: 0.41, sweepAngle: 0.52, width: 0.058, upCurl: 0.068, idx: 3 },
    { baseX: 0.95, baseY: 0.062, baseZ: 0.22, len: 0.36, sweepAngle: 0.68, width: 0.056, upCurl: 0.050, idx: 4 },
    { baseX: 0.88, baseY: 0.056, baseZ: 0.27, len: 0.30, sweepAngle: 0.84, width: 0.054, upCurl: 0.036, idx: 5 },
  ];

  // 6-vertex thin diamond/cambered feather blade cross-section [chordFrac -0.5..0.5, thickFrac, isTop]
  const bladeProf: [number, number, boolean][] = [
    [-0.5, 0.0, true],
    [-0.12, 0.65, true],
    [0.5, 0.0, true],
    [0.5, -0.05, false],
    [-0.12, -0.25, false],
    [-0.5, -0.05, false],
  ];
  const segs = 4;
  const m = bladeProf.length;

  for (const f of fingers) {
    const dirX = side * Math.cos(f.sweepAngle);
    const dirZ = Math.sin(f.sweepAngle);
    const perpX = -side * Math.sin(f.sweepAngle);
    const perpZ = Math.cos(f.sweepAngle);

    interface BladePt {
      p: [number, number, number];
      rgb: RGB;
      u: number;
      v: number;
    }

    const rings: BladePt[][] = [];
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      // Realistic emarginated raptor primary feather: wide near base, notched/narrower slotted tip!
      const notch = t > 0.42 ? 0.64 : 1.0;
      const taper = Math.sin(Math.min(1, t * 0.88 + 0.12) * Math.PI * 0.94) * notch;
      const w = Math.max(0.008, f.width * taper);
      const thick = 0.011 * (1 - t * 0.72);
      const cx = side * f.baseX + dirX * f.len * t;
      const cz = f.baseZ + dirZ * f.len * t;
      // Natural aerodynamic upward primary tip curl
      const cy = f.baseY + f.upCurl * t * t;
      const topRgb: RGB = t > 0.32 ? UMBER_DEEP : UMBER_DARK;
      const botRgb: RGB = t > 0.4 ? UMBER_DARK : BUFF_UNDER;

      rings.push(
        bladeProf.map(([cf, tf, isTop]) => ({
          p: [cx + perpX * cf * w, cy + tf * thick, cz + perpZ * cf * w],
          rgb: isTop ? topRgb : botRgb,
          u: t,
          v: cf + 0.5,
        })),
      );
    }

    // Encode both side and finger index in param: side * (idx + 1)
    const param = side * (f.idx + 1);
    const pushTri = (a: BladePt, b: BladePt, c: BladePt) => {
      pushVertex(acc, a.p, a.rgb, outerBone, outerBone, 1, a.u, a.v, FEAT_PRIMARY, param);
      pushVertex(acc, b.p, b.rgb, outerBone, outerBone, 1, b.u, b.v, FEAT_PRIMARY, param);
      pushVertex(acc, c.p, c.rgb, outerBone, outerBone, 1, c.u, c.v, FEAT_PRIMARY, param);
    };

    for (let s = 0; s < segs; s++) {
      const r0 = rings[s], r1 = rings[s + 1];
      for (let k = 0; k < m; k++) {
        const kn = (k + 1) % m;
        if (side < 0) {
          pushTri(r0[k], r1[k], r1[kn]);
          pushTri(r0[k], r1[kn], r0[kn]);
        } else {
          pushTri(r0[k], r1[kn], r1[k]);
          pushTri(r0[k], r0[kn], r1[kn]);
        }
      }
    }
  }
  return finalizePart(acc);
}

/** Build 7 overlapping sculpted tail rectrices that fan radially in the vertex shader. */
function buildEagleTail(): THREE.BufferGeometry {
  const acc = makeAccum();
  const bladeProf: [number, number, boolean][] = [
    [-0.5, 0.0, true],
    [0.0, 0.6, true],
    [0.5, 0.0, true],
    [0.5, -0.05, false],
    [0.0, -0.22, false],
    [-0.5, -0.05, false],
  ];
  const m = bladeProf.length;
  const segs = 4;

  // 7 tail feathers from left (-3) to right (+3); center feathers slightly longer for classic wedged golden-eagle tail!
  for (let idx = -3; idx <= 3; idx++) {
    const absI = Math.abs(idx);
    const len = 0.68 - absI * 0.032;
    const width = 0.115 - absI * 0.008;
    const baseY = PIVOT_TAIL.y + (3 - absI) * 0.0035;
    const baseX = idx * 0.018;
    const baseZ = PIVOT_TAIL.z;

    interface TailPt {
      p: [number, number, number];
      rgb: RGB;
      u: number;
      v: number;
    }

    const rings: TailPt[][] = [];
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      const w = width * (0.42 + 0.58 * Math.sin(Math.min(1, t * 0.78 + 0.22) * Math.PI * 0.85));
      const thick = 0.014 * (1 - t * 0.6);
      const z = baseZ + t * len;
      const y = baseY - 0.012 * t * t;
      // Golden eagle signature: pale mottled base with bold dark terminal band!
      const topRgb: RGB = t > 0.52 ? UMBER_DEEP : t > 0.26 ? TAIL_BASE : UMBER_MANTLE;
      const botRgb: RGB = t > 0.56 ? UMBER_DARK : TAIL_BASE;
      rings.push(
        bladeProf.map(([cf, tf, isTop]) => ({
          p: [baseX + cf * w, y + tf * thick, z],
          rgb: isTop ? topRgb : botRgb,
          u: t,
          v: cf + 0.5,
        })),
      );
    }

    const pushTri = (a: TailPt, b: TailPt, c: TailPt) => {
      pushVertex(acc, a.p, a.rgb, BONE_TAIL, BONE_TAIL, 1, a.u, a.v, FEAT_TAIL, idx);
      pushVertex(acc, b.p, b.rgb, BONE_TAIL, BONE_TAIL, 1, b.u, b.v, FEAT_TAIL, idx);
      pushVertex(acc, c.p, c.rgb, BONE_TAIL, BONE_TAIL, 1, c.u, c.v, FEAT_TAIL, idx);
    };
    for (let s = 0; s < segs; s++) {
      const r0 = rings[s], r1 = rings[s + 1];
      for (let k = 0; k < m; k++) {
        const kn = (k + 1) % m;
        pushTri(r0[k], r1[kn], r1[k]);
        pushTri(r0[k], r0[kn], r1[kn]);
      }
    }
  }
  return finalizePart(acc);
}

function paintTalonPrimitive(
  raw: THREE.BufferGeometry,
  rgb: RGB,
  side: -1 | 1,
  ang: number,
  hubX: number,
  hubZ: number,
  reachSpan: number,
): THREE.BufferGeometry {
  const geo = raw.index ? raw.toNonIndexed() : raw;
  if (geo !== raw) raw.dispose();
  if (geo.getAttribute('uv')) geo.deleteAttribute('uv');
  const posAttr = geo.getAttribute('position');
  const n = posAttr.count;
  const col = new Float32Array(n * 3);
  const bone = new Float32Array(n * 2);
  const wgt = new Float32Array(n * 2);
  const feat = new Float32Array(n * 4);
  const dx = Math.sin(ang);
  const dz = -Math.cos(ang);
  const invSpan = 1 / Math.max(0.05, reachSpan);
  for (let i = 0; i < n; i++) {
    col[i * 3] = rgb[0];
    col[i * 3 + 1] = rgb[1];
    col[i * 3 + 2] = rgb[2];
    bone[i * 2] = BONE_LEGS;
    bone[i * 2 + 1] = BONE_LEGS;
    wgt[i * 2] = 1;
    wgt[i * 2 + 1] = 0;
    const rad = (posAttr.getX(i) - hubX) * dx + (posAttr.getZ(i) - hubZ) * dz;
    feat[i * 4] = clamp(rad * invSpan, 0, 1.25);
    feat[i * 4 + 1] = ang;
    feat[i * 4 + 2] = FEAT_TALON;
    feat[i * 4 + 3] = side;
  }
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aBone', new THREE.BufferAttribute(bone, 2));
  geo.setAttribute('aWeight', new THREE.BufferAttribute(wgt, 2));
  geo.setAttribute('aFeat', new THREE.BufferAttribute(feat, 4));
  geo.computeVertexNormals();
  return geo;
}

/** Build feathered golden-eagle tarsi ("booted eagle trousers"), scaly gold toes, and curved black talons. */
function buildEagleLegs(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const py = PIVOT_LEGS.y, pz = PIVOT_LEGS.z;

  for (const side of [-1, 1] as const) {
    const lx = side * 0.105;
    // Feathered upper thigh ("trousers") extending down the tarsus (golden eagles are booted to the toes!)
    const thigh = new THREE.CylinderGeometry(0.042, 0.058, 0.26, 8);
    thigh.translate(lx, py - 0.12, pz + 0.02);
    parts.push(paintPrimitive(thigh, UMBER_MANTLE, BONE_LEGS, FEAT_BODY));

    const tarsus = new THREE.CylinderGeometry(0.026, 0.038, 0.24, 7);
    tarsus.rotateX(0.14);
    tarsus.translate(lx, py - 0.34, pz - 0.01);
    parts.push(paintPrimitive(tarsus, CHESTNUT, BONE_LEGS, FEAT_BODY));

    // Foot hub + 3 forward toes + 1 rear hallux + curved black talons resting at y ~ -0.64..-0.72
    const ankleY = py - 0.47;
    const ankleZ = pz - 0.03;
    const toes: [number, number, number][] = [
      [-0.36, 0.11, 0.042], // outer/inner front toes
      [0.0, 0.13, 0.048],   // middle front toe
      [0.36, 0.11, 0.042],  // inner/outer front toes
      [Math.PI, 0.095, 0.046], // rear hallux
    ];
    for (const [ang, toeLen, talonLen] of toes) {
      const dx = Math.sin(ang);
      const dz = -Math.cos(ang);
      const reachSpan = toeLen + talonLen * 0.6;
      const toe = new THREE.CylinderGeometry(0.011, 0.015, toeLen, 5);
      toe.rotateX(Math.PI / 2);
      toe.rotateY(-ang);
      toe.translate(lx + dx * toeLen * 0.5, ankleY - 0.012, ankleZ + dz * toeLen * 0.5);
      parts.push(paintTalonPrimitive(toe, FOOT_GOLD, side, ang, lx, ankleZ, reachSpan));

      const talon = new THREE.ConeGeometry(0.010, talonLen, 5);
      talon.rotateX(Math.PI + 0.35);
      talon.rotateY(-ang);
      talon.translate(lx + dx * (toeLen + 0.012), ankleY - 0.032, ankleZ + dz * (toeLen + 0.012));
      parts.push(paintTalonPrimitive(talon, TALON_DARK, side, ang, lx, ankleZ, reachSpan));
    }
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build the complete single-mesh, 8-bone skinned Golden Eagle geometry (~3,200 triangles, 1 draw call). */
export function buildGoldenEagleGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [
    buildEagleTorso(),
    buildEagleHead(),
    buildEagleTail(),
    buildEagleLegs(),
  ];

  for (const side of [-1, 1] as const) {
    const innerB = side === -1 ? BONE_L_INNER : BONE_R_INNER;
    const outerB = side === -1 ? BONE_L_OUTER : BONE_R_OUTER;
    // Broad soaring arm (body shoulder -> mid-arm -> carpal wrist -> outer hand)
    parts.push(
      buildWingLoft(
        [
          { x: side * 0.12, y: 0.055, zLead: -0.26, zTrail: 0.34, thick: 0.088, topCol: UMBER_MANTLE, botCol: BUFF_UNDER, b0: BONE_BODY, b1: innerB, w0: 0.65, spanU: 0.0 },
          { x: side * 0.28, y: 0.072, zLead: -0.32, zTrail: 0.35, thick: 0.076, topCol: CHESTNUT, botCol: BUFF_UNDER, b0: innerB, b1: BONE_BODY, w0: 0.85, spanU: 0.22 },
          { x: side * 0.54, y: 0.088, zLead: -0.33, zTrail: 0.34, thick: 0.060, topCol: UMBER_MANTLE, botCol: BUFF_UNDER, b0: innerB, b1: innerB, w0: 1.0, spanU: 0.45 },
          { x: side * 0.76, y: 0.095, zLead: -0.28, zTrail: 0.33, thick: 0.048, topCol: UMBER_DARK, botCol: UMBER_MANTLE, b0: innerB, b1: outerB, w0: 0.5, spanU: 0.65 },
          { x: side * 0.96, y: 0.090, zLead: -0.18, zTrail: 0.31, thick: 0.034, topCol: UMBER_DARK, botCol: UMBER_DARK, b0: outerB, b1: innerB, w0: 0.9, spanU: 0.84 },
          { x: side * 1.12, y: 0.082, zLead: -0.04, zTrail: 0.26, thick: 0.020, topCol: UMBER_DEEP, botCol: UMBER_DARK, b0: outerB, b1: outerB, w0: 1.0, spanU: 1.0 },
        ],
        side,
      ),
    );
    parts.push(buildPrimaryFingers(side));
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Compact single-mesh soaring eagle silhouette for the instanced ambient flock (~72 triangles). */
function buildAmbientEagleGeometry(): THREE.BufferGeometry {
  const acc = makeAccum();
  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number], rgb: RGB) => {
    pushVertex(acc, a, rgb, 0, 0, 1, 0, 0, 0, 0);
    pushVertex(acc, b, rgb, 0, 0, 1, 0, 0, 0, 0);
    pushVertex(acc, c, rgb, 0, 0, 1, 0, 0, 0, 0);
  };
  // Streamlined diamond torso + wedged tail
  const nose: [number, number, number] = [0, 0.02, -0.58];
  const tailL: [number, number, number] = [-0.22, 0.02, 0.82];
  const tailR: [number, number, number] = [0.22, 0.02, 0.82];
  const tailMid: [number, number, number] = [0, 0.02, 0.88];
  const top: [number, number, number] = [0, 0.12, -0.05];
  const bot: [number, number, number] = [0, -0.08, -0.05];
  const lSide: [number, number, number] = [-0.14, 0.02, -0.02];
  const rSide: [number, number, number] = [0.14, 0.02, -0.02];
  const rump: [number, number, number] = [0, 0.03, 0.42];

  pushTri(nose, top, rSide, GOLDEN_NAPE);
  pushTri(nose, lSide, top, GOLDEN_NAPE);
  pushTri(nose, rSide, bot, UMBER_DARK);
  pushTri(nose, bot, lSide, UMBER_DARK);
  pushTri(top, rump, rSide, UMBER_MANTLE);
  pushTri(top, lSide, rump, UMBER_MANTLE);
  pushTri(bot, rSide, rump, BUFF_UNDER);
  pushTri(bot, rump, lSide, BUFF_UNDER);
  pushTri(rump, tailL, tailMid, UMBER_DEEP);
  pushTri(rump, tailMid, tailR, UMBER_DEEP);

  // Broad soaring wings with upturned slotted tips
  for (const side of [-1, 1] as const) {
    const r0L: [number, number, number] = [side * 0.12, 0.04, -0.22];
    const r0T: [number, number, number] = [side * 0.12, 0.03, 0.24];
    const mL: [number, number, number] = [side * 0.72, 0.09, -0.24];
    const mT: [number, number, number] = [side * 0.72, 0.06, 0.22];
    const tipL: [number, number, number] = [side * 1.28, 0.16, -0.02];
    const tipT: [number, number, number] = [side * 1.22, 0.13, 0.26];
    if (side > 0) {
      pushTri(r0L, r0T, mT, UMBER_MANTLE);
      pushTri(r0L, mT, mL, UMBER_MANTLE);
      pushTri(mL, mT, tipT, UMBER_DEEP);
      pushTri(mL, tipT, tipL, UMBER_DEEP);
    } else {
      pushTri(r0L, mT, r0T, UMBER_MANTLE);
      pushTri(r0L, mL, mT, UMBER_MANTLE);
      pushTri(mL, tipT, mT, UMBER_DEEP);
      pushTri(mL, tipL, tipT, UMBER_DEEP);
    }
  }

  const geo = finalizePart(acc);
  geo.deleteAttribute('aBone');
  geo.deleteAttribute('aWeight');
  geo.deleteAttribute('aFeat');
  return geo;
}

interface BirdSceneDepthUniforms {
  uSceneDepth: { value: THREE.Texture };
  uDepthRes: { value: THREE.Vector2 };
  uDepthJitterUv: { value: THREE.Vector2 };
  uUseSceneDepth: { value: boolean };
}

const FALLBACK_BIRD_DEPTH = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.needsUpdate = true;
  return tex;
})();

const BIRD_SCENE_DEPTH_GLSL = /* glsl */ `
  uniform sampler2D uSceneDepth;
  uniform vec2 uDepthRes;
  uniform vec2 uDepthJitterUv;
  uniform bool uUseSceneDepth;
  bool occludedBySceneDepth() {
    if (!uUseSceneDepth) return false;
    vec2 dUv = clamp(gl_FragCoord.xy / max(uDepthRes, vec2(1.0)) + uDepthJitterUv, vec2(0.0005), vec2(0.9995));
    return gl_FragCoord.z > textureLod(uSceneDepth, dUv, 0.0).r + 1e-6;
  }
`;

/**
 * Single-draw-call GPU-skinned Golden Eagle material with procedural feather-barb & directional
 * covert detailing, golden-bronze iridescent sheen, stoop aeroelastic trailing-edge flutter,
 * dynamic primary splay/tip curl, radial tail fanning, and articulated talon splay/grip.
 */
function createEagleMaterial(env: Env, boneUniforms: THREE.Matrix4[], sceneDepth: BirdSceneDepthUniforms) {
  const uBones = { value: boneUniforms };
  // x = diveTuck, y = spreadBrake, z = wingLoad, w = tailFan
  const uPose = { value: new THREE.Vector4(0, 0, 0.2, 0.3) };
  // x = perchBlend, y = tailPitch, z = talonOpen (0 = tucked/gripped, 1 = wide open flare), w = motionScale (0 under reducedMotion)
  const uPosture = { value: new THREE.Vector4(0, 0, 0, 1) };
  // Normalized high-airspeed slipstream factor in [0, 1] for continuous aerodynamic primary/secondary feather flutter
  const uAirspeed = { value: 0 };

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...sceneDepth,
      uBones,
      uPose,
      uPosture,
      uAirspeed,
    },
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      uniform mat4 uBones[${BONE_COUNT}];
      uniform vec4 uPose;
      uniform vec4 uPosture;
      uniform float uAirspeed;
      uniform float uTime;
      attribute vec3 aColor;
      attribute vec2 aBone;
      attribute vec2 aWeight;
      attribute vec4 aFeat;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying vec4 vFeat;

      void main() {
        vec3 p = position;
        vec3 n = normal;
        float kind = floor(aFeat.z + 0.5);
        float perch = uPosture.x;
        float talonOpen = uPosture.z;
        float motionScale = uPosture.w;

        // 1. Primary finger feather splay, dive sweep, aeroelastic tip curl, and high-speed stoop flutter!
        if (kind == 1.0) {
          float side = sign(aFeat.w);
          float idx = abs(aFeat.w) - 1.0; // 0 (leading) .. 5 (trailing)
          float t = clamp(aFeat.x, 0.0, 1.0);
          float diveTuck = uPose.x;
          float spread = uPose.y;
          float load = uPose.z;
          // Separate individual primary fingers wider when soaring slowly or flaring, tighten in dive/perch
          float splayZ = (idx - 2.2) * (0.045 * spread - 0.032 * diveTuck) * t * (1.0 - perch);
          float sweepZ = (diveTuck * 0.20 - spread * 0.09) * t * (1.0 - perch);
          float tipCurlY = (load * 0.14 + spread * 0.07 - diveTuck * 0.08) * t * t * (1.0 - perch);
          // High-speed aeroelastic trailing-edge primary feather flutter in steep stoops & fast slipstream (0 under reducedMotion)
          float stoopFlutter = clamp(max(smoothstep(0.35, 0.95, diveTuck), uAirspeed * 0.85), 0.0, 1.0) * (1.0 - perch) * motionScale;
          float fWave = sin(uTime * 38.0 + idx * 1.45 + t * 5.0) * 0.65
                      + sin(uTime * 61.0 - idx * 2.1 + side * 1.3) * 0.35;
          p.z += splayZ + sweepZ + fWave * stoopFlutter * 0.008 * t;
          p.y += tipCurlY + fWave * stoopFlutter * (0.018 + 0.010 * load) * t * t;
        }

        // 1b. Trailing-edge secondary feather aeroelastic flutter on wing loft during steep stoops & fast flight
        if (kind == 5.0) {
          float trailEdge = smoothstep(0.58, 1.0, aFeat.y) * smoothstep(0.16, 0.92, aFeat.x);
          float stoopFlutter = clamp(max(smoothstep(0.38, 0.95, uPose.x), uAirspeed * 0.78), 0.0, 1.0) * (1.0 - perch) * motionScale;
          float secWave = sin(uTime * 34.0 + aFeat.x * 16.0 + aFeat.w * 2.1) * 0.70
                        + sin(uTime * 57.0 + aFeat.x * 29.0) * 0.30;
          p.y += secWave * stoopFlutter * trailEdge * (0.014 + 0.006 * uPose.z);
        }

        // 2. Radial tail feather fanning around tail pivot (0, 0.035, 0.44)
        if (kind == 2.0) {
          float slot = aFeat.w; // -3 .. +3
          float fan = uPose.w;
          float ang = slot * mix(0.035 + 0.145 * fan, 0.03, perch);
          vec3 rel = p - vec3(0.0, 0.035, 0.44);
          float c = cos(ang);
          float s = sin(ang);
          p = vec3(rel.x * c + rel.z * s, rel.y, -rel.x * s + rel.z * c) + vec3(0.0, 0.035, 0.44);
          n = vec3(n.x * c + n.z * s, n.y, -n.x * s + n.z * c);
        }

        // 3. Articulated talon splay & grip around ankle hub (side * 0.105, -0.575, 0.01)
        if (kind == 6.0) {
          float side = sign(aFeat.w);
          float ang = aFeat.y;
          float reach = clamp(aFeat.x, 0.0, 1.25);
          vec3 hub = vec3(side * 0.105, -0.575, 0.01);
          vec3 rel = p - hub;

          // Spread outer front toes wide during flaring grab, narrow snugly when tucked in flight
          float isOuterFront = step(0.10, abs(ang)) * step(abs(ang), 1.50);
          float fanDelta = isOuterFront * sign(ang) * mix(mix(-0.20, 0.28, talonOpen), 0.04, perch);
          float cf = cos(fanDelta);
          float sf = sin(fanDelta);
          rel.xz = vec2(rel.x * cf - rel.z * sf, rel.x * sf + rel.z * cf);
          n.xz = vec2(n.x * cf - n.z * sf, n.x * sf + n.z * cf);

          // Radial pitch open/curl along each toe's outward axis (including opposing rear hallux)
          float effAng = ang + fanDelta;
          vec2 dir = vec2(sin(effAng), -cos(effAng));
          vec2 perp = vec2(-dir.y, dir.x);
          float rad = dot(rel.xz, dir);
          float lat = dot(rel.xz, perp);

          float flyCurl = mix(-0.42, 0.32, talonOpen);
          float gripCurl = -0.34 * smoothstep(0.25, 1.05, reach);
          float pitchAng = mix(flyCurl, gripCurl, perch) * smoothstep(0.02, 0.45, reach);
          float cp = cos(pitchAng);
          float sp = sin(pitchAng);

          float newRad = rad * cp - rel.y * sp;
          float newY = rad * sp + rel.y * cp;
          rel.xz = dir * newRad + perp * lat;
          rel.y = newY;
          p = hub + rel;

          float nRad = dot(n.xz, dir);
          float nLat = dot(n.xz, perp);
          n.xz = dir * (nRad * cp - n.y * sp) + perp * nLat;
          n.y = nRad * sp + n.y * cp;
        }

        int b0 = int(aBone.x + 0.5);
        int b1 = int(aBone.y + 0.5);
        mat4 skin = uBones[b0] * aWeight.x + uBones[b1] * aWeight.y;

        vec4 localPos = skin * vec4(p, 1.0);
        vec3 localNrm = normalize(mat3(skin) * n);
        vec4 wp = modelMatrix * localPos;
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * localNrm);
        vColor = aColor;
        vFeat = aFeat;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${BIRD_SCENE_DEPTH_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying vec4 vFeat;

      void main() {
        if (occludedBySceneDepth()) discard;
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 col = vColor;
        float kind = floor(vFeat.z + 0.5);
        float u = vFeat.x;
        float v = vFeat.y;

        // Analytic feather barbule & directional covert-overlap texture (zero texture fetches!)
        if (kind == 5.0) {
          // Wing coverts & secondary flight feathers: directional overlapping scallop tiers + lip micro-shadow + fine barbules
          float tierCoord = v * 4.2 + 0.14 * sin(u * 26.0);
          float tierFrac = fract(tierCoord);
          float covertEdge = smoothstep(0.0, 0.18, tierFrac) * (1.0 - 0.16 * smoothstep(0.82, 1.0, tierFrac));
          float barbs = 0.90 + 0.14 * sin(u * 72.0 + v * 14.0);
          float carpalBar = smoothstep(0.18, 0.52, u) * (1.0 - smoothstep(0.55, 0.78, u))
                          * smoothstep(0.10, 0.45, v) * (1.0 - smoothstep(0.55, 0.85, v));
          col *= mix(0.80, 1.08, covertEdge) * barbs;
          col = mix(col, col * vec3(1.36, 1.18, 0.92), carpalBar * 0.48);
        } else if (kind == 1.0) {
          // Slotted primary feathers: crisp rachis shaft + subtle dark tip bar
          float rachis = 1.0 - smoothstep(0.0, 0.10, abs(v - 0.38));
          float barbs = 0.92 + 0.10 * sin(u * 54.0);
          col = mix(col * barbs, col * 0.62, rachis * 0.35);
        } else if (kind == 2.0) {
          // Tail rectrices: subtle horizontal barring & bold subterminal band
          float bar = 0.92 + 0.12 * sin(u * 30.0);
          col *= bar;
        } else if (kind == 3.0) {
          // Golden-bronze nape hackles: layered sunlit lanceolate plumage texture
          float hackle = 0.90 + 0.16 * sin(u * 42.0 + v * 28.0) * (0.72 + 0.28 * sin(v * 74.0));
          col *= hackle;
        } else if (kind == 0.0) {
          // Torso & dorsal mantle overlapping directional contour feathers
          float contour = 0.91 + 0.13 * sin(v * 38.0 + sin(u * 28.0) * 1.6);
          float imbricate = smoothstep(0.0, 0.24, fract(v * 6.5 + 0.22 * sin(u * 18.0)));
          col *= contour * mix(0.92, 1.05, imbricate);
        }

        vec3 lit = shade(col, n, vWorld, 1.0);

        // Specular glint on glossy beak/eyes/talons & warm golden-bronze iridescent sheen on nape/mantle
        vec3 viewDir = normalize(cameraPosition - vWorld);
        vec3 halfV = normalize(uSunDir + viewDir);
        float ndh = max(dot(n, halfV), 0.0);
        float fresnel = pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 3.0);
        if (kind == 4.0 || kind == 6.0) {
          lit += uSunLight * pow(ndh, 48.0) * 0.42;
        } else if (kind == 3.0) {
          vec3 bronzeSheen = mix(vec3(1.12, 0.82, 0.36), vec3(1.26, 0.96, 0.48), fresnel);
          lit += uSunLight * bronzeSheen * (pow(ndh, 24.0) * 0.34 + pow(ndh, 8.0) * 0.08);
          lit += (uSunLight * 0.16 + skyLight(n) * 0.18) * fresnel;
        } else {
          // Directional dorsal mantle & covert bronze iridescence + rim light separating eagle silhouette
          float dorsal = smoothstep(0.05, 0.55, n.y);
          float sheenMask = (kind == 5.0 || kind == 0.0) ? dorsal : 0.35 * dorsal;
          vec3 mantleBronze = mix(vec3(1.04, 0.76, 0.40), vec3(1.18, 0.88, 0.48), fresnel);
          lit += uSunLight * mantleBronze * pow(ndh, 24.0) * 0.20 * sheenMask;
          lit += (uSunLight * 0.12 + skyLight(n) * 0.22) * fresnel;
        }

        gl_FragColor = vec4(applyHaze(lit, vec3(0.0), vWorld), 1.0);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'bird-eagle-pbr-v2';

  return { mat, uPose, uPosture, uAirspeed };
}

function createAmbientFlockMaterial(env: Env, sceneDepth: BirdSceneDepthUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...sceneDepth,
    },
    transparent: true,
    depthWrite: true,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    premultipliedAlpha: true,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float iOpacity;
      attribute float iPhase;
      attribute float iFlap;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vOpacity;
      void main() {
        vec3 p = position;
        float span = abs(p.x);
        float bend = sin(iPhase) * iFlap * span * 0.40;
        p.y += bend;
        vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix * instanceMatrix) * normal);
        vColor = aColor;
        vOpacity = iOpacity;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${BIRD_SCENE_DEPTH_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vOpacity;
      void main() {
        if (vOpacity < 0.02 || occludedBySceneDepth()) discard;
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 lit = shade(vColor, n, vWorld, 1.0);
        vec3 outCol = applyHaze(lit, vec3(0.0), vWorld);
        gl_FragColor = vec4(outCol * vOpacity, vOpacity);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'bird-ambient-flock-v1';
  return mat;
}

interface FlockMember {
  orbitAngle: number;
  orbitSpeed: number;
  orbitRadius: number;
  aheadOffset: number;
  heightOffset: number;
  scale: number;
  cyclePhase: number;
  cyclePeriod: number;
  flapRate: number;
  flapPhase: number;
}

export interface BirdRig {
  group: THREE.Group;
  setVisible(visible: boolean): void;
  setSceneDepth?(depth: THREE.DepthTexture | null, width: number, height: number): void;
  setDepthJitterUv?(offset: THREE.Vector2): void;
  update(
    state: BirdFlightState,
    dtSec: number,
    surfaceHeight: (x: number, z: number) => number,
    reducedMotion: boolean,
    cameraPos?: THREE.Vector3,
    trailScale?: number,
    scaleX?: number,
    scaleZ?: number,
  ): void;
  dispose(): void;
}

const AMBIENT_BIRD_COUNT = 5;
const TRAIL_SAMPLES = 18;
const TRAIL_MAX_AGE = 0.14;
const THERMAL_MOTE_COUNT = 28;
const PERCH_FX_COUNT = 24;
const PERCH_FX_DUST_COUNT = 16;
const PERCH_FX_LIFE = 0.9;

function createPerchFxMaterial(env: Env, sceneDepth: BirdSceneDepthUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...sceneDepth,
    },
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    premultipliedAlpha: true,
    vertexShader: /* glsl */ `
      attribute float aSize;
      attribute float aAlpha;
      attribute float aPhase;
      attribute float aKind;
      varying float vAlpha;
      varying float vPhase;
      varying float vKind;
      void main() {
        vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
        float dist = max(2.5, -mv.z);
        vAlpha = aAlpha;
        vPhase = aPhase;
        vKind = aKind;
        gl_PointSize = clamp(aSize * 260.0 / dist, 2.0, 26.0);
        gl_Position = vAlpha > 0.006 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${BIRD_SCENE_DEPTH_GLSL}
      varying float vAlpha;
      varying float vPhase;
      varying float vKind;
      void main() {
        if (vAlpha < 0.006 || occludedBySceneDepth()) discard;
        vec2 d = gl_PointCoord - 0.5;
        float dayMix = smoothstep(-0.04, 0.16, uSunDir.y);
        float sunAmt = length(uSunLight);
        if (vKind > 0.5) {
          // Rotating sunlit drifting eagle feather mote
          float ang = vPhase * 6.28318 + uTime * 3.2;
          float c = cos(ang);
          float s = sin(ang);
          vec2 r = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
          vec2 oval = vec2(r.x * 1.15, r.y * 3.1);
          float r2 = dot(oval, oval);
          if (r2 > 0.25) discard;
          float shape = 1.0 - smoothstep(0.06, 0.25, r2);
          vec3 featherDay = vec3(0.54, 0.38, 0.18) * (0.75 + 0.55 * sunAmt) + uSunLight * 0.22;
          vec3 featherNight = skyLight(vec3(0.0, 1.0, 0.0)) * 0.9 + vec3(0.28, 0.22, 0.16);
          vec3 col = clamp(mix(featherNight, featherDay, dayMix), 0.0, 2.2);
          float outA = clamp(vAlpha * shape * 0.82, 0.0, 0.85);
          gl_FragColor = vec4(col * outA, outA);
        } else {
          // Soft radial downwash dust puff
          float r2 = dot(d, d);
          if (r2 > 0.25) discard;
          float puff = exp(-r2 * 13.0) * (1.0 - smoothstep(0.14, 0.25, r2));
          vec3 dustDay = mix(uHorizon, vec3(0.86, 0.78, 0.64), 0.52) * (0.72 + 0.36 * sunAmt);
          vec3 dustNight = skyLight(vec3(0.0, 1.0, 0.0)) * 1.1 + vec3(0.42, 0.38, 0.34) * (0.18 + 0.22 * uCity);
          vec3 col = clamp(mix(dustNight, dustDay, dayMix), 0.0, 1.8);
          float outA = clamp(vAlpha * puff * 0.48, 0.0, 0.52);
          gl_FragColor = vec4(col * outA, outA);
        }
      }
    `,
  });
  mat.customProgramCacheKey = () => 'bird-perch-fx-v1';
  return mat;
}

function createThermalShimmerMaterial(env: Env, sceneDepth: BirdSceneDepthUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...sceneDepth,
    },
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute float aSize;
      attribute float aAlpha;
      attribute float aPhase;
      varying float vAlpha;
      varying float vPhase;
      void main() {
        vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
        float dist = max(4.0, -mv.z);
        vAlpha = aAlpha;
        vPhase = aPhase;
        gl_PointSize = clamp(aSize * 210.0 / dist, 1.5, 14.0);
        gl_Position = vAlpha > 0.008 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${BIRD_SCENE_DEPTH_GLSL}
      varying float vAlpha;
      varying float vPhase;
      void main() {
        if (vAlpha < 0.008 || occludedBySceneDepth()) discard;
        // Slightly vertically stretched sunlit thermal wisp
        vec2 d = gl_PointCoord - 0.5;
        vec2 stretched = vec2(d.x * 1.65, d.y * 0.92);
        float r2 = dot(stretched, stretched);
        if (r2 > 0.25) discard;
        float core = exp(-r2 * 16.0) * (1.0 - smoothstep(0.14, 0.25, r2));
        float dayMix = smoothstep(-0.04, 0.16, uSunDir.y);
        float twinkle = 0.78 + 0.22 * sin(uTime * 2.4 + vPhase * 6.28318);
        vec3 warmSun = mix(uHorizon, vec3(1.0, 0.94, 0.78), 0.58) * (0.85 + 0.35 * length(uSunLight));
        vec3 duskCol = skyLight(vec3(0.0, 1.0, 0.0)) * 1.4 + vec3(0.82, 0.88, 1.0) * 0.22;
        vec3 col = clamp(mix(duskCol, warmSun, dayMix), 0.0, 2.4);
        gl_FragColor = vec4(col * core * twinkle * 0.55, vAlpha * core * 0.36);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'bird-thermal-shimmer-v1';
  return mat;
}

function createWingtipTrailMaterial(env: Env, sceneDepth: BirdSceneDepthUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...sceneDepth,
    },
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    premultipliedAlpha: true,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute float aAlpha;
      attribute float aAcross;
      varying float vAlpha;
      varying float vAcross;
      varying vec3 vWorld;
      void main() {
        vAlpha = aAlpha;
        vAcross = aAcross;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${BIRD_SCENE_DEPTH_GLSL}
      varying float vAlpha;
      varying float vAcross;
      varying vec3 vWorld;
      void main() {
        if (vAlpha < 0.005 || occludedBySceneDepth()) discard;
        float across = sin(clamp(vAcross, 0.0, 1.0) * 3.14159265);
        // Whisper-subtle translucent aerodynamic air-wake core (natural humid vortex shimmer, never chalk-white stripes)
        float acrossD = (vAcross - 0.5) * 4.4;
        float core = exp(-(acrossD * acrossD));
        float soft = across * across;
        float a = (soft * 0.042 + core * 0.058) * vAlpha;
        if (a < 0.004) discard;
        float dayMix = smoothstep(-0.05, 0.12, uSunDir.y);
        float golden = smoothstep(-0.04, 0.04, uSunDir.y) * (1.0 - smoothstep(0.10, 0.28, uSunDir.y));
        vec3 outerTint = mix(uHorizon, vec3(0.96, 0.87, 0.74), golden * 0.55);
        vec3 coreTint = mix(mix(uHorizon, vec3(0.96, 0.97, 0.98), 0.42), vec3(1.0, 0.94, 0.84), golden * 0.45);
        vec3 dayCol = mix(outerTint, coreTint, core * 0.65) * (0.92 + 0.26 * length(uSunLight));
        vec3 nightCol = mix(skyLight(vec3(0.0, 1.0, 0.0)) * 1.35 + vec3(0.45, 0.54, 0.68) * 0.14, vec3(0.85, 0.74, 0.58) * (0.22 * uCity) + vec3(0.32, 0.42, 0.56), core * 0.5);
        vec3 col = clamp(mix(nightCol, dayCol, dayMix), 0.0, 2.2);
        float outA = clamp(a, 0.0, 0.11);
        gl_FragColor = vec4(col * outA, outA);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'bird-wingtip-trail-v1';
  return mat;
}

/**
 * Create the articulated single-draw-call Golden Eagle rig (8-bone GPU skinning,
 * 6 slotted primary fingers per wing, 7 fanning tail feathers, folding wings & perching talons)
 * plus its lightweight instanced ambient flock (5 soaring companions, 1 draw call).
 */
export function buildBirdRig(env: Env): BirdRig {
  const root = new THREE.Group();
  root.name = 'bird-flight-rig';
  root.visible = false;

  const geometries: THREE.BufferGeometry[] = [];
  const sceneDepth: BirdSceneDepthUniforms = {
    uSceneDepth: { value: FALLBACK_BIRD_DEPTH },
    uDepthRes: { value: new THREE.Vector2(1, 1) },
    uDepthJitterUv: { value: new THREE.Vector2(0, 0) },
    uUseSceneDepth: { value: false },
  };
  const boneUniforms = Array.from({ length: BONE_COUNT }, () => new THREE.Matrix4());
  const { mat: eagleMat, uPose, uPosture, uAirspeed } = createEagleMaterial(env, boneUniforms, sceneDepth);

  const birdRoot = new THREE.Group();
  birdRoot.name = 'player-bird';
  birdRoot.rotation.order = 'YXZ';
  root.add(birdRoot);

  const eagleGeo = buildGoldenEagleGeometry();
  geometries.push(eagleGeo);
  const eagleMesh = new THREE.Mesh(eagleGeo, eagleMat);
  eagleMesh.name = 'player-eagle';
  eagleMesh.frustumCulled = false;
  birdRoot.add(eagleMesh);

  // Off-scene lightweight bone hierarchy used to compute exact parent->child bone matrices (zero extra draw calls!)
  const rigRoot = new THREE.Object3D();
  const bodyBone = new THREE.Object3D();
  const headBone = new THREE.Object3D();
  const lInnerBone = new THREE.Object3D();
  const lOuterBone = new THREE.Object3D();
  const rInnerBone = new THREE.Object3D();
  const rOuterBone = new THREE.Object3D();
  const tailBone = new THREE.Object3D();
  const legsBone = new THREE.Object3D();

  headBone.position.copy(PIVOT_HEAD);
  lInnerBone.position.copy(PIVOT_L_SHLD);
  lOuterBone.position.copy(PIVOT_L_WRST).sub(PIVOT_L_SHLD);
  rInnerBone.position.copy(PIVOT_R_SHLD);
  rOuterBone.position.copy(PIVOT_R_WRST).sub(PIVOT_R_SHLD);
  tailBone.position.copy(PIVOT_TAIL);
  legsBone.position.copy(PIVOT_LEGS);

  rigRoot.add(bodyBone);
  bodyBone.add(headBone, lInnerBone, rInnerBone, tailBone, legsBone);
  lInnerBone.add(lOuterBone);
  rInnerBone.add(rOuterBone);

  const bones = [bodyBone, headBone, lInnerBone, lOuterBone, rInnerBone, rOuterBone, tailBone, legsBone];
  rigRoot.updateMatrixWorld(true);
  const bindInvs = bones.map((b) => b.matrixWorld.clone().invert());

  // Lightweight instanced ambient soaring eagles (5 companions, 1 draw call)
  const flockGeo = buildAmbientEagleGeometry();
  geometries.push(flockGeo);
  const flockOpacity = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  const flockPhase = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  const flockFlap = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  flockGeo.setAttribute('iOpacity', flockOpacity);
  flockGeo.setAttribute('iPhase', flockPhase);
  flockGeo.setAttribute('iFlap', flockFlap);
  const flockMat = createAmbientFlockMaterial(env, sceneDepth);
  const flockMesh = new THREE.InstancedMesh(flockGeo, flockMat, AMBIENT_BIRD_COUNT);
  flockMesh.name = 'ambient-birds';
  flockMesh.frustumCulled = false;
  root.add(flockMesh);

  const members: FlockMember[] = [
    { orbitAngle: 0.4, orbitSpeed: 0.24, orbitRadius: 42, aheadOffset: 48, heightOffset: 9, scale: 0.72, cyclePhase: 0.0, cyclePeriod: 24, flapRate: 6.2, flapPhase: 0.3 },
    { orbitAngle: 1.9, orbitSpeed: -0.19, orbitRadius: 58, aheadOffset: 62, heightOffset: 16, scale: 0.64, cyclePhase: 5.0, cyclePeriod: 28, flapRate: 5.5, flapPhase: 1.8 },
    { orbitAngle: 3.3, orbitSpeed: 0.21, orbitRadius: 36, aheadOffset: 38, heightOffset: 6, scale: 0.60, cyclePhase: 11.5, cyclePeriod: 22, flapRate: 6.8, flapPhase: 3.1 },
    { orbitAngle: 4.7, orbitSpeed: -0.16, orbitRadius: 72, aheadOffset: 76, heightOffset: 22, scale: 0.75, cyclePhase: 17.0, cyclePeriod: 31, flapRate: 5.0, flapPhase: 4.2 },
    { orbitAngle: 5.6, orbitSpeed: 0.27, orbitRadius: 48, aheadOffset: 54, heightOffset: 13, scale: 0.62, cyclePhase: 21.0, cyclePeriod: 26, flapRate: 6.0, flapPhase: 5.4 },
  ];

  const dummy = new THREE.Object3D();
  dummy.rotation.order = 'YXZ';
  let elapsed = 0;

  // Wingtip vapour ribbons (left + right merged into 1 single draw call, zero per-frame allocations).
  const vertsPerRibbon = TRAIL_SAMPLES * 2;
  const trisPerRibbon = (TRAIL_SAMPLES - 1) * 2;
  const trailPositions = new Float32Array(vertsPerRibbon * 2 * 3);
  const trailAlphas = new Float32Array(vertsPerRibbon * 2);
  const trailAcross = new Float32Array(vertsPerRibbon * 2);
  const trailIndices = new Uint16Array(trisPerRibbon * 2 * 3);
  for (let side = 0; side < 2; side++) {
    const vBase = side * vertsPerRibbon;
    const iBase = side * trisPerRibbon * 3;
    for (let s = 0; s < TRAIL_SAMPLES; s++) {
      trailAcross[vBase + s * 2] = 0;
      trailAcross[vBase + s * 2 + 1] = 1;
    }
    for (let s = 0; s < TRAIL_SAMPLES - 1; s++) {
      const a = vBase + s * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      const idx = iBase + s * 6;
      trailIndices[idx] = a;
      trailIndices[idx + 1] = b;
      trailIndices[idx + 2] = c;
      trailIndices[idx + 3] = b;
      trailIndices[idx + 4] = d;
      trailIndices[idx + 5] = c;
    }
  }
  const trailGeo = new THREE.BufferGeometry();
  const trailPosAttr = new THREE.BufferAttribute(trailPositions, 3);
  trailPosAttr.setUsage(THREE.DynamicDrawUsage);
  const trailAlphaAttr = new THREE.BufferAttribute(trailAlphas, 1);
  trailAlphaAttr.setUsage(THREE.DynamicDrawUsage);
  trailGeo.setAttribute('position', trailPosAttr);
  trailGeo.setAttribute('aAlpha', trailAlphaAttr);
  trailGeo.setAttribute('aAcross', new THREE.BufferAttribute(trailAcross, 1));
  trailGeo.setIndex(new THREE.BufferAttribute(trailIndices, 1));
  geometries.push(trailGeo);
  const trailMat = createWingtipTrailMaterial(env, sceneDepth);
  const trailMesh = new THREE.Mesh(trailGeo, trailMat);
  trailMesh.name = 'bird-wingtip-trails';
  trailMesh.frustumCulled = false;
  trailMesh.renderOrder = 3;
  trailMesh.visible = false;
  root.add(trailMesh);

  interface RibbonBuf {
    x: Float64Array;
    y: Float64Array;
    z: Float64Array;
    age: Float32Array;
    strength: Float32Array;
    count: number;
  }
  const makeRibbon = (): RibbonBuf => ({
    x: new Float64Array(TRAIL_SAMPLES),
    y: new Float64Array(TRAIL_SAMPLES),
    z: new Float64Array(TRAIL_SAMPLES),
    age: new Float32Array(TRAIL_SAMPLES),
    strength: new Float32Array(TRAIL_SAMPLES),
    count: 0,
  });
  const ribbons: [RibbonBuf, RibbonBuf] = [makeRibbon(), makeRibbon()];

  // Subtle sunlit rising thermal shimmer motes around the soaring eagle (zero per-frame allocations)
  const thermalPositions = new Float32Array(THERMAL_MOTE_COUNT * 3);
  const thermalSizes = new Float32Array(THERMAL_MOTE_COUNT);
  const thermalAlphas = new Float32Array(THERMAL_MOTE_COUNT);
  const thermalPhases = new Float32Array(THERMAL_MOTE_COUNT);
  const moteAngle = new Float32Array(THERMAL_MOTE_COUNT);
  const moteRadius = new Float32Array(THERMAL_MOTE_COUNT);
  const moteRelY = new Float32Array(THERMAL_MOTE_COUNT);
  const moteRise = new Float32Array(THERMAL_MOTE_COUNT);
  const moteSwirl = new Float32Array(THERMAL_MOTE_COUNT);
  for (let i = 0; i < THERMAL_MOTE_COUNT; i++) {
    const f = i / THERMAL_MOTE_COUNT;
    const h1 = ((Math.sin(i * 127.1 + 1.3) * 43758.5453) % 1 + 1) % 1;
    const h2 = ((Math.sin(i * 269.5 + 3.7) * 43758.5453) % 1 + 1) % 1;
    moteAngle[i] = f * Math.PI * 2 + h1 * 1.4;
    moteRadius[i] = 3.2 + h2 * 12.5;
    moteRelY[i] = -6.0 + f * 14.0;
    moteRise[i] = 2.1 + h1 * 2.3;
    moteSwirl[i] = (i % 2 === 0 ? 1 : -1) * (0.28 + h2 * 0.42);
    thermalSizes[i] = 0.28 + h2 * 0.34;
    thermalPhases[i] = h1;
  }
  const thermalPosAttr = new THREE.BufferAttribute(thermalPositions, 3).setUsage(THREE.DynamicDrawUsage);
  const thermalAlphaAttr = new THREE.BufferAttribute(thermalAlphas, 1).setUsage(THREE.DynamicDrawUsage);
  const thermalGeo = new THREE.BufferGeometry();
  thermalGeo.setAttribute('position', thermalPosAttr);
  thermalGeo.setAttribute('aSize', new THREE.BufferAttribute(thermalSizes, 1));
  thermalGeo.setAttribute('aAlpha', thermalAlphaAttr);
  thermalGeo.setAttribute('aPhase', new THREE.BufferAttribute(thermalPhases, 1));
  geometries.push(thermalGeo);
  const thermalMat = createThermalShimmerMaterial(env, sceneDepth);
  const thermalPoints = new THREE.Points(thermalGeo, thermalMat);
  thermalPoints.name = 'bird-thermal-shimmer';
  thermalPoints.frustumCulled = false;
  thermalPoints.renderOrder = 3;
  thermalPoints.visible = false;
  root.add(thermalPoints);
  let thermalVis = 0;

  // Perch landing & takeoff radial downwash dust + sunlit drifting feather burst (24 particles, 1 draw call, zero allocs)
  const perchFxPositions = new Float32Array(PERCH_FX_COUNT * 3);
  const perchFxSizes = new Float32Array(PERCH_FX_COUNT);
  const perchFxAlphas = new Float32Array(PERCH_FX_COUNT);
  const perchFxPhases = new Float32Array(PERCH_FX_COUNT);
  const perchFxKinds = new Float32Array(PERCH_FX_COUNT);
  const perchWorldX = new Float64Array(PERCH_FX_COUNT);
  const perchWorldY = new Float64Array(PERCH_FX_COUNT);
  const perchWorldZ = new Float64Array(PERCH_FX_COUNT);
  const perchVelX = new Float32Array(PERCH_FX_COUNT);
  const perchVelY = new Float32Array(PERCH_FX_COUNT);
  const perchVelZ = new Float32Array(PERCH_FX_COUNT);
  const perchBaseSize = new Float32Array(PERCH_FX_COUNT);
  for (let i = 0; i < PERCH_FX_COUNT; i++) {
    const isFeather = i >= PERCH_FX_DUST_COUNT;
    const h1 = ((Math.sin(i * 151.7 + 2.1) * 43758.5453) % 1 + 1) % 1;
    perchFxKinds[i] = isFeather ? 1 : 0;
    perchFxPhases[i] = h1;
    perchBaseSize[i] = isFeather ? 0.24 + h1 * 0.16 : 0.42 + h1 * 0.34;
    perchFxSizes[i] = perchBaseSize[i];
  }
  const perchPosAttr = new THREE.BufferAttribute(perchFxPositions, 3).setUsage(THREE.DynamicDrawUsage);
  const perchSizeAttr = new THREE.BufferAttribute(perchFxSizes, 1).setUsage(THREE.DynamicDrawUsage);
  const perchAlphaAttr = new THREE.BufferAttribute(perchFxAlphas, 1).setUsage(THREE.DynamicDrawUsage);
  const perchFxGeo = new THREE.BufferGeometry();
  perchFxGeo.setAttribute('position', perchPosAttr);
  perchFxGeo.setAttribute('aSize', perchSizeAttr);
  perchFxGeo.setAttribute('aAlpha', perchAlphaAttr);
  perchFxGeo.setAttribute('aPhase', new THREE.BufferAttribute(perchFxPhases, 1));
  perchFxGeo.setAttribute('aKind', new THREE.BufferAttribute(perchFxKinds, 1));
  geometries.push(perchFxGeo);
  const perchFxMat = createPerchFxMaterial(env, sceneDepth);
  const perchFxPoints = new THREE.Points(perchFxGeo, perchFxMat);
  perchFxPoints.name = 'bird-perch-fx';
  perchFxPoints.frustumCulled = false;
  perchFxPoints.renderOrder = 3;
  perchFxPoints.visible = false;
  root.add(perchFxPoints);
  let perchFxActive = false;
  let perchFxAge = 0;
  let talonOpenState = 0;

  const spawnPerchBurst = (
    originX: number,
    originY: number,
    originZ: number,
    sx: number,
    sy: number,
    isTakeoff: boolean,
  ) => {
    const groundY = originY - EAGLE_PERCH_HEIGHT + 0.08;
    const dustSpeedBase = isTakeoff ? 3.2 : 2.3;
    const dustSpeedSpan = isTakeoff ? 2.4 : 1.9;
    for (let i = 0; i < PERCH_FX_COUNT; i++) {
      const isFeather = i >= PERCH_FX_DUST_COUNT;
      const h1 = ((Math.sin((i + 1) * 127.1 + (isTakeoff ? 7.3 : 1.9)) * 43758.5453) % 1 + 1) % 1;
      const h2 = ((Math.sin((i + 1) * 269.5 + (isTakeoff ? 4.1 : 3.7)) * 43758.5453) % 1 + 1) % 1;
      if (!isFeather) {
        const ang = (i / PERCH_FX_DUST_COUNT) * Math.PI * 2 + (h1 - 0.5) * 0.35;
        const r0 = 0.24 + h2 * 0.32;
        const spd = dustSpeedBase + h1 * dustSpeedSpan;
        perchWorldX[i] = originX + (Math.cos(ang) * r0) / sx;
        perchWorldY[i] = groundY + h2 * 0.14;
        perchWorldZ[i] = originZ + (Math.sin(ang) * r0) / sy;
        perchVelX[i] = Math.cos(ang) * spd;
        perchVelY[i] = (isTakeoff ? 0.9 : 0.45) + h2 * 0.85;
        perchVelZ[i] = Math.sin(ang) * spd;
      } else {
        const fIdx = i - PERCH_FX_DUST_COUNT;
        const ang = (fIdx / (PERCH_FX_COUNT - PERCH_FX_DUST_COUNT)) * Math.PI * 2 + h1 * 0.7;
        const r0 = 0.38 + h2 * 0.65;
        const spd = (isTakeoff ? 1.8 : 1.2) + h1 * 1.1;
        perchWorldX[i] = originX + (Math.cos(ang) * r0) / sx;
        perchWorldY[i] = originY - 0.1 + h2 * 0.38;
        perchWorldZ[i] = originZ + (Math.sin(ang) * r0) / sy;
        perchVelX[i] = Math.cos(ang) * spd;
        perchVelY[i] = (isTakeoff ? 1.55 : 0.95) + h2 * 0.85;
        perchVelZ[i] = Math.sin(ang) * spd;
      }
      perchFxSizes[i] = perchBaseSize[i];
    }
    perchFxActive = true;
    perchFxAge = 0;
  };

  const resetTrails = () => {
    ribbons[0].count = 0;
    ribbons[1].count = 0;
    trailAlphas.fill(0);
    trailAlphaAttr.needsUpdate = true;
    trailMesh.visible = false;
    thermalVis = 0;
    thermalAlphas.fill(0);
    thermalAlphaAttr.needsUpdate = true;
    thermalPoints.visible = false;
    perchFxActive = false;
    perchFxAge = 0;
    perchFxAlphas.fill(0);
    perchAlphaAttr.needsUpdate = true;
    perchFxPoints.visible = false;
  };
  const tipBindL = new THREE.Vector3(-1.46, 0.17, 0.06);
  const tipBindR = new THREE.Vector3(1.46, 0.17, 0.06);
  const tipWorld = new THREE.Vector3();
  const camLocalVec = new THREE.Vector3();
  const segDir = new THREE.Vector3();
  const toCam = new THREE.Vector3();
  const sideVec = new THREE.Vector3();

  const updateRibbon = (
    rib: RibbonBuf,
    sideIndex: number,
    tipCanonX: number,
    tipCanonY: number,
    tipCanonZ: number,
    anchorX: number,
    anchorY: number,
    anchorZ: number,
    sx: number,
    sy: number,
    intensity: number,
    dt: number,
    camLocal: THREE.Vector3,
  ): boolean => {
    for (let i = 0; i < rib.count; i++) rib.age[i] += dt;
    while (rib.count > 0 && rib.age[rib.count - 1] >= TRAIL_MAX_AGE) rib.count--;

    const movedSq =
      rib.count > 0
        ? ((tipCanonX - rib.x[0]) * sx) ** 2 + (tipCanonY - rib.y[0]) ** 2 + ((tipCanonZ - rib.z[0]) * sy) ** 2
        : Infinity;
    if (intensity > 0.02 || rib.count > 0) {
      if (rib.count === 0) {
        if (intensity > 0.02) {
          rib.x[0] = tipCanonX; rib.y[0] = tipCanonY; rib.z[0] = tipCanonZ;
          rib.age[0] = 0; rib.strength[0] = intensity; rib.count = 1;
        }
      } else if (movedSq > 0.16) {
        const nextCount = Math.min(TRAIL_SAMPLES, rib.count + 1);
        for (let i = nextCount - 1; i >= 1; i--) {
          rib.x[i] = rib.x[i - 1]; rib.y[i] = rib.y[i - 1]; rib.z[i] = rib.z[i - 1];
          rib.age[i] = rib.age[i - 1]; rib.strength[i] = rib.strength[i - 1];
        }
        rib.x[0] = tipCanonX; rib.y[0] = tipCanonY; rib.z[0] = tipCanonZ;
        rib.age[0] = 0; rib.strength[0] = intensity; rib.count = nextCount;
      } else {
        rib.x[0] = tipCanonX; rib.y[0] = tipCanonY; rib.z[0] = tipCanonZ;
        rib.age[0] = 0; rib.strength[0] = intensity;
      }
    }

    const vBase = sideIndex * vertsPerRibbon;
    if (rib.count < 2) {
      for (let s = 0; s < TRAIL_SAMPLES; s++) {
        trailAlphas[vBase + s * 2] = 0;
        trailAlphas[vBase + s * 2 + 1] = 0;
      }
      return false;
    }

    let anyVisible = false;
    for (let s = 0; s < TRAIL_SAMPLES; s++) {
      const idx = Math.min(s, rib.count - 1);
      // Rebase Float64 canonical world trail history relative to the current eagle anchor before
      // Float32 GPU upload so ribbons stay sub-millimetre sharp from Okinawa (26N) to Sapporo (43N).
      const px = (rib.x[idx] - anchorX) * sx;
      const py = rib.y[idx] - anchorY;
      const pz = (rib.z[idx] - anchorZ) * sy;
      const prevIdx = Math.max(0, idx - 1);
      const nextIdx = Math.min(rib.count - 1, idx + 1);
      segDir.set(
        (rib.x[prevIdx] - rib.x[nextIdx]) * sx,
        rib.y[prevIdx] - rib.y[nextIdx],
        (rib.z[prevIdx] - rib.z[nextIdx]) * sy,
      );
      if (segDir.lengthSq() < 1e-6) segDir.set(0, 0, -1); else segDir.normalize();

      toCam.set(camLocal.x - px, camLocal.y - py, camLocal.z - pz);
      if (toCam.lengthSq() < 1e-6) toCam.set(0, 1, 0); else toCam.normalize();

      sideVec.crossVectors(segDir, toCam);
      if (sideVec.lengthSq() < 1e-6) sideVec.set(1, 0, 0); else sideVec.normalize();

      const life = Math.max(0, 1 - rib.age[idx] / TRAIL_MAX_AGE);
      const tailFade = s < rib.count ? life * life * life : 0;
      const headFade = idx === 0 ? 0.25 : 1.0;
      const alpha = rib.strength[idx] * tailFade * headFade;
      if (alpha > 0.008) anyVisible = true;
      const halfW = 0.015 + (1 - life) * 0.044;

      const p0 = (vBase + s * 2) * 3;
      trailPositions[p0] = px - sideVec.x * halfW;
      trailPositions[p0 + 1] = py - sideVec.y * halfW;
      trailPositions[p0 + 2] = pz - sideVec.z * halfW;
      trailPositions[p0 + 3] = px + sideVec.x * halfW;
      trailPositions[p0 + 4] = py + sideVec.y * halfW;
      trailPositions[p0 + 5] = pz + sideVec.z * halfW;

      trailAlphas[vBase + s * 2] = alpha;
      trailAlphas[vBase + s * 2 + 1] = alpha;
    }
    return anyVisible;
  };

  return {
    group: root,
    setVisible(visible: boolean) {
      root.visible = visible;
      if (!visible) resetTrails();
    },
    setSceneDepth(depth: THREE.DepthTexture | null, width: number, height: number) {
      sceneDepth.uSceneDepth.value = depth ?? FALLBACK_BIRD_DEPTH;
      sceneDepth.uDepthRes.value.set(Math.max(1, width), Math.max(1, height));
      sceneDepth.uUseSceneDepth.value = Boolean(depth);
    },
    setDepthJitterUv(offset: THREE.Vector2) {
      sceneDepth.uDepthJitterUv.value = offset;
    },
    update(state, dtSec, surfaceHeight, reducedMotion, cameraPos, trailScale = 1, scaleX, scaleZ) {
      const dt = Math.max(0, Math.min(0.1, dtSec));
      elapsed += dt;
      const { sx, sy } = resolveRenderScale(state.x, state.z, scaleX, scaleZ);

      const perch = clamp(state.perchBlend ?? 0, 0, 1);
      const diveTuck = clamp(state.diveTuck ?? 0, 0, 1);
      const spreadBrake = clamp(state.spreadBrake ?? 0, 0, 1);
      const tailFan = clamp(state.tailFan ?? 0.3, 0, 1);
      const tailPitch = clamp(state.tailPitch ?? 0, -1, 0.3);
      const wingLoad = clamp(state.wingLoad ?? 0.2, 0, 1);

      const targetTalonOpen =
        state.phase === 'flaring'
          ? 1
          : state.phase === 'takeoff'
            ? 0.52
            : state.phase === 'landed'
              ? 0
              : spreadBrake * 0.45;
      talonOpenState =
        dt <= 0
          ? targetTalonOpen
          : talonOpenState + (targetTalonOpen - talonOpenState) * (1 - Math.exp(-8.5 * dt));

      uPose.value.set(diveTuck, spreadBrake, wingLoad, tailFan);
      uPosture.value.set(perch, tailPitch, clamp(talonOpenState, 0, 1), reducedMotion ? 0 : 1);
      const speedRush = clamp((state.speed - 25) / 36, 0, 1);
      uAirspeed.value = clamp(Math.max(speedRush, state.boostBlend * 0.72), 0, 1) * (1 - perch);

      // Hide eagle body cleanly once the camera approaches within the brow envelope (< 1.35 m)
      // so both Chase -> Eagle Eye and Eagle Eye -> Chase glide smoothly over the eagle's crown!
      const isFirstPerson = state.cameraMode === 'first-person' || state.cameraMode === 'cockpit';
      if (cameraPos) {
        const cdx = (cameraPos.x - state.x) * sx;
        const cdy = cameraPos.y - state.y;
        const cdz = (cameraPos.z - state.z) * sy;
        eagleMesh.visible = cdx * cdx + cdy * cdy + cdz * cdz >= 1.35 * 1.35;
      } else {
        eagleMesh.visible = !isFirstPerson;
      }

      // Orient player eagle around local (0, 0, 0) so all dynamic GPU buffers sit near zero with full Float32 precision;
      // root holds the world/render anchor (scene.ts overrides root.position with worldToRenderX/Z).
      const totalRollDeg = state.bankDeg + (state.visualRollDeg ?? 0);
      root.position.set(state.x, state.y, state.z);
      birdRoot.position.set(0, 0, 0);
      birdRoot.rotation.set(state.pitchDeg * RAD, -state.yawDeg * RAD, -totalRollDeg * RAD);

      const amp = state.flapAmp * (1 - perch);
      const phase = state.flapPhase;
      const sinP = Math.sin(phase);
      const cosP = Math.cos(phase);
      const sinLag = Math.sin(phase - 0.82);

      // 1. Body upright perch tilt + subtle wingbeat lift heave / calm perched breathing
      const heaveY = reducedMotion ? 0 : -sinP * 0.06 * amp + Math.sin(elapsed * 2.1) * 0.012 * perch;
      bodyBone.position.set(0, heaveY - 0.04 * perch, 0);
      bodyBone.rotation.set(0.56 * perch, 0, 0);

      // 2. Head: steady horizon gaze, looking into turns in flight & scanning Kyoto when perched
      const perchScanYaw = reducedMotion ? 0 : Math.sin(elapsed * 0.62) * 0.42 * perch;
      const headPitch = lerp(-state.pitchDeg * RAD * 0.20, -0.48, perch);
      const headYaw = lerp(-state.bankDeg * RAD * 0.28, perchScanYaw, perch);
      headBone.rotation.set(headPitch, headYaw, 0);

      // 3. Articulated 2-joint wings (gliding dihedral, deep S-curve flapping, dive & high-speed sweep tuck, braking spread, perched fold)
      const speedTuck = speedRush * 0.16 * (1 - spreadBrake);
      const flyShldZ = 0.09 + wingLoad * 0.06 + sinP * 0.56 * amp - (diveTuck + speedTuck * 0.45) * 0.14 + spreadBrake * 0.05;
      const flyWristZ = -0.10 + wingLoad * 0.04 + sinLag * 0.48 * amp - (diveTuck + speedTuck * 0.45) * 0.12 - spreadBrake * 0.04;
      const flySweepY = diveTuck * 0.38 + speedTuck - spreadBrake * 0.16 + (1 - Math.max(0, sinP)) * 0.07 * amp;
      const flyTwistX = cosP * 0.16 * amp + spreadBrake * 0.24 - diveTuck * 0.06;

      // Perched folded wing angles (tucked neatly back and down along the eagle's flanks)
      const shldZ = lerp(flyShldZ, -0.76, perch);
      const shldY = lerp(flySweepY, 1.18, perch);
      const shldX = lerp(flyTwistX, 0.44, perch);
      const wristZ = lerp(flyWristZ, 0.54, perch);
      const wristY = lerp(diveTuck * 0.16 - spreadBrake * 0.08, -0.64, perch);

      rInnerBone.rotation.set(shldX, -shldY, shldZ);
      lInnerBone.rotation.set(shldX, shldY, -shldZ);
      rOuterBone.rotation.set(0, -wristY, wristZ);
      lOuterBone.rotation.set(0, wristY, -wristZ);

      // 4. Tail: pitches down as an airbrake when flaring/slowing, twists subtly into turns, droops calmly when perched
      const tailRotX = lerp(tailPitch * 0.48 - state.pitchDeg * RAD * 0.12, -0.42, perch);
      const tailRotZ = lerp(-state.bankDeg * RAD * 0.22, 0, perch);
      tailBone.rotation.set(tailRotX, 0, tailRotZ);

      // 5. Legs & talons: tucked streamlined under undertail coverts in cruise/dive, reaching forward during flare, standing straight when perched
      const flareReach = state.phase === 'flaring' ? 0.85 : spreadBrake * 0.45;
      const legPitch = lerp(lerp(-1.54, -0.18, flareReach), -0.56, perch);
      const tuckLift = (1 - perch) * (1 - flareReach);
      legsBone.position.set(
        PIVOT_LEGS.x,
        PIVOT_LEGS.y + 0.075 * tuckLift,
        PIVOT_LEGS.z + 0.06 * tuckLift,
      );
      legsBone.rotation.set(legPitch, 0, 0);

      // Upload 8 bone skinning matrices
      rigRoot.updateMatrixWorld(true);
      for (let i = 0; i < BONE_COUNT; i++) {
        boneUniforms[i].multiplyMatrices(bones[i].matrixWorld, bindInvs[i]);
      }

      // Wingtip vapour trails (off under reduced motion, perched, or tier 0)
      if (reducedMotion || trailScale <= 0 || perch > 0.15) {
        if (trailMesh.visible || ribbons[0].count > 0 || ribbons[1].count > 0) {
          ribbons[0].count = 0;
          ribbons[1].count = 0;
          trailAlphas.fill(0);
          trailAlphaAttr.needsUpdate = true;
          trailMesh.visible = false;
        }
      } else {
        // Transform wingtips in (0, 0, 0)-centered local space, store in Float64 canonical coords,
        // and write Float32 GPU ribbon vertices relative to the current anchor.
        birdRoot.updateMatrix();
        if (cameraPos) {
          camLocalVec.set(
            (cameraPos.x - state.x) * sx,
            cameraPos.y - state.y,
            (cameraPos.z - state.z) * sy,
          );
        } else {
          camLocalVec.set(0, 4, 12);
        }
        const rollActive = state.rollDir ? Math.sin(Math.PI * clamp(state.rollProgress ?? 0, 0, 1)) : 0;
        const rawTrail =
          computeWingtipTrailIntensity({
            bankDeg: state.bankDeg,
            boostBlend: state.boostBlend,
            speed: state.speed,
            rollActive,
            gLoad: state.gLoad,
          }) * trailScale;

        tipWorld.copy(tipBindL).applyMatrix4(boneUniforms[BONE_L_OUTER]).applyMatrix4(birdRoot.matrix);
        const tipLCX = state.x + tipWorld.x / sx;
        const tipLCY = state.y + tipWorld.y;
        const tipLCZ = state.z + tipWorld.z / sy;
        const visL = updateRibbon(ribbons[0], 0, tipLCX, tipLCY, tipLCZ, state.x, state.y, state.z, sx, sy, rawTrail, dt, camLocalVec);

        tipWorld.copy(tipBindR).applyMatrix4(boneUniforms[BONE_R_OUTER]).applyMatrix4(birdRoot.matrix);
        const tipRCX = state.x + tipWorld.x / sx;
        const tipRCY = state.y + tipWorld.y;
        const tipRCZ = state.z + tipWorld.z / sy;
        const visR = updateRibbon(ribbons[1], 1, tipRCX, tipRCY, tipRCZ, state.x, state.y, state.z, sx, sy, rawTrail, dt, camLocalVec);

        const anyVis = visL || visR;
        trailMesh.visible = anyVis;
        if (anyVis) {
          trailPosAttr.needsUpdate = true;
          trailAlphaAttr.needsUpdate = true;
        }
      }

      // Subtle rising sunlit thermal shimmer air-mote wisps when thermalLift > 0.35
      const lift = Number.isFinite(state.thermalLift) ? state.thermalLift : 0;
      const thermalTarget =
        reducedMotion || trailScale <= 0 || perch > 0.15 || lift <= 0.35
          ? 0
          : clamp((lift - 0.35) / 1.65, 0, 1) * trailScale;
      thermalVis += (thermalTarget - thermalVis) * (1 - Math.exp(-(thermalTarget > thermalVis ? 4.2 : 3.2) * dt));
      if (thermalVis < 0.01 && thermalTarget === 0) {
        thermalVis = 0;
        thermalPoints.visible = false;
      } else {
        thermalPoints.visible = true;
        const riseBoost = 0.72 + 0.35 * clamp(lift, 0, 4.5);
        for (let i = 0; i < THERMAL_MOTE_COUNT; i++) {
          moteAngle[i] += moteSwirl[i] * dt;
          moteRelY[i] += moteRise[i] * riseBoost * dt;
          if (moteRelY[i] > 8.0) moteRelY[i] -= 14.0;
          const frac = clamp((moteRelY[i] + 6.0) / 14.0, 0, 1);
          const envFade = Math.sin(frac * Math.PI);
          const r = moteRadius[i];
          const p3 = i * 3;
          thermalPositions[p3] = Math.cos(moteAngle[i]) * r;
          thermalPositions[p3 + 1] = moteRelY[i];
          thermalPositions[p3 + 2] = Math.sin(moteAngle[i]) * r;
          thermalAlphas[i] = thermalVis * envFade * envFade;
        }
        thermalPosAttr.needsUpdate = true;
        thermalAlphaAttr.needsUpdate = true;
      }

      // Perch landing / takeoff radial downwash dust + sunlit drifting feather burst (latitude-anchored in Float64)
      if (reducedMotion || trailScale <= 0) {
        if (perchFxActive || perchFxPoints.visible) {
          perchFxActive = false;
          perchFxAge = 0;
          perchFxAlphas.fill(0);
          perchAlphaAttr.needsUpdate = true;
          perchFxPoints.visible = false;
        }
      } else {
        if (state.justLanded || state.justTookOff) {
          spawnPerchBurst(state.x, state.y, state.z, sx, sy, Boolean(state.justTookOff));
        }
        if (perchFxActive) {
          perchFxAge += dt;
          if (perchFxAge >= PERCH_FX_LIFE) {
            perchFxActive = false;
            perchFxAge = 0;
            perchFxAlphas.fill(0);
            perchAlphaAttr.needsUpdate = true;
            perchFxPoints.visible = false;
          } else {
            const lifeFrac = clamp(perchFxAge / PERCH_FX_LIFE, 0, 1);
            const fadeIn = clamp(0.35 + (perchFxAge / 0.06) * 0.65, 0.35, 1);
            const fadeOut = (1 - lifeFrac) * (1 - lifeFrac);
            const dustDrag = Math.exp(-3.4 * dt);
            const featherDrag = Math.exp(-1.9 * dt);
            const baseAlpha = fadeIn * fadeOut * trailScale;
            for (let i = 0; i < PERCH_FX_COUNT; i++) {
              const isFeather = i >= PERCH_FX_DUST_COUNT;
              if (dt > 0) {
                if (!isFeather) {
                  perchVelX[i] *= dustDrag;
                  perchVelZ[i] *= dustDrag;
                  perchVelY[i] = perchVelY[i] * dustDrag - 0.55 * dt;
                  perchWorldX[i] += (perchVelX[i] * dt) / sx;
                  perchWorldY[i] += perchVelY[i] * dt;
                  perchWorldZ[i] += (perchVelZ[i] * dt) / sy;
                } else {
                  const flutter = Math.sin(perchFxAge * 9.5 + perchFxPhases[i] * 6.28318) * 0.65;
                  perchVelX[i] *= featherDrag;
                  perchVelZ[i] *= featherDrag;
                  perchVelY[i] = perchVelY[i] * featherDrag - 1.35 * dt;
                  perchWorldX[i] += ((perchVelX[i] + flutter) * dt) / sx;
                  perchWorldY[i] += perchVelY[i] * dt;
                  perchWorldZ[i] += ((perchVelZ[i] - flutter * 0.7) * dt) / sy;
                }
              }
              const p3 = i * 3;
              perchFxPositions[p3] = (perchWorldX[i] - state.x) * sx;
              perchFxPositions[p3 + 1] = perchWorldY[i] - state.y;
              perchFxPositions[p3 + 2] = (perchWorldZ[i] - state.z) * sy;
              perchFxSizes[i] = isFeather
                ? perchBaseSize[i] * (1 - lifeFrac * 0.18)
                : perchBaseSize[i] * (1 + lifeFrac * 0.95);
              perchFxAlphas[i] = isFeather ? baseAlpha : baseAlpha * (1 - lifeFrac * 0.25);
            }
            perchFxPoints.visible = true;
            perchPosAttr.needsUpdate = true;
            perchSizeAttr.needsUpdate = true;
            perchAlphaAttr.needsUpdate = true;
          }
        }
      }

      // Update lightweight instanced ambient companions soaring nearby (true-metre offsets around eagle)
      const yawRad = state.yawDeg * RAD;
      const sinY = Math.sin(yawRad);
      const cosY = Math.cos(yawRad);
      const rightX = cosY;
      const rightZ = sinY;

      for (let i = 0; i < AMBIENT_BIRD_COUNT; i++) {
        const m = members[i];
        m.orbitAngle += m.orbitSpeed * dt;
        m.flapPhase += m.flapRate * dt;

        const cycle = 0.5 + 0.5 * Math.sin(((elapsed + m.cyclePhase) / m.cyclePeriod) * Math.PI * 2);
        const opacity = reducedMotion ? 0.55 : Math.max(0, Math.min(1, (cycle - 0.22) / 0.35));

        const ca = Math.cos(m.orbitAngle);
        const sa = Math.sin(m.orbitAngle);
        const localRight = ca * m.orbitRadius;
        const localAhead = m.aheadOffset + sa * m.orbitRadius * 0.65;

        const offX = sinY * localAhead + rightX * localRight;
        const offZ = -cosY * localAhead + rightZ * localRight;
        const floor = surfaceHeight(state.x + offX / sx, state.z + offZ / sy);
        const wy = Math.max(floor + 24, state.y + m.heightOffset + Math.sin(m.orbitAngle * 1.5) * 3.5);

        const dLocalRight = -sa * m.orbitRadius * m.orbitSpeed;
        const dLocalAhead = ca * m.orbitRadius * 0.65 * m.orbitSpeed;
        const vx = state.vx * sx * 0.72 + sinY * dLocalAhead + rightX * dLocalRight;
        const vz = state.vz * sy * 0.72 - cosY * dLocalAhead + rightZ * dLocalRight;
        const heading = Math.atan2(vx, -vz);
        const bank = Math.max(-0.45, Math.min(0.45, m.orbitSpeed * 1.25));

        dummy.position.set(offX, wy - state.y, offZ);
        dummy.rotation.set(0, -heading, -bank);
        dummy.scale.setScalar(m.scale);
        dummy.updateMatrix();
        flockMesh.setMatrixAt(i, dummy.matrix);
        flockOpacity.setX(i, opacity);
        flockPhase.setX(i, m.flapPhase);
        const burst = Math.max(0, Math.sin(elapsed * 0.55 + m.cyclePhase) - 0.35) / 0.65;
        flockFlap.setX(i, reducedMotion ? 0 : 0.15 + burst * 0.75);
      }

      flockMesh.instanceMatrix.needsUpdate = true;
      flockOpacity.needsUpdate = true;
      flockPhase.needsUpdate = true;
      flockFlap.needsUpdate = true;
    },
    dispose() {
      for (const g of geometries) g.dispose();
      eagleMat.dispose();
      flockMat.dispose();
      trailMat.dispose();
      thermalMat.dispose();
      perchFxMat.dispose();
    },
  };
}
