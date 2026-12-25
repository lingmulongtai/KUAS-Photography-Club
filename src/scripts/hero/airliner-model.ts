import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ENV_GLSL, type Env } from './env';
import { M_PER_DEG_LAT, M_PER_DEG_LON, fromLocal } from './geo';
import { KANSAI_BLEND_BAND_M, KANSAI_CORE_BOX, distOutsideBox, tileMetresPerDegree } from './render-origin';
import { SHADOW_LAYER } from './shadow';
import type { AirlinerFlightState } from './airliner-flight';

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smooth01 = (x: number, edge0: number, edge1: number) => {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};

// Shared aeroelastic wing-flex constants (matched verbatim in vertex & shadow depth shaders)
const WING_FLEX_ROOT_X = 3.0;
const WING_FLEX_SPAN_M = 27.1;
const WING_FLEX_AMP_M = 1.85;

function wingFlexDisp(absX: number, wingFlex: number): number {
  const span = clamp((absX - WING_FLEX_ROOT_X) / WING_FLEX_SPAN_M, 0, 1);
  return (wingFlex - 1.0) * WING_FLEX_AMP_M * span * span * (0.65 + 0.35 * span);
}

function wingFlexSlope(absX: number, wingFlex: number): number {
  const span = clamp((absX - WING_FLEX_ROOT_X) / WING_FLEX_SPAN_M, 0, 1);
  return (wingFlex - 1.0) * (WING_FLEX_AMP_M / WING_FLEX_SPAN_M) * (1.30 * span + 1.05 * span * span);
}

function resolveAirlinerRenderScale(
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
type AnimVec4 = readonly [number, number, number, number];

// Crisp Japanese Dreamliner palette calibrated to ENV_GLSL linear HDR lighting (avoids sunlit bloom blowout)
const FUSE_WHITE: RGB = [0.47, 0.50, 0.54];
const FUSE_BELLY: RGB = [0.23, 0.26, 0.31];
const WING_SILVER: RGB = [0.36, 0.39, 0.44];
const LIVERY_NAVY: RGB = [0.024, 0.085, 0.31];
const LIVERY_CYAN: RGB = [0.032, 0.29, 0.42];
const COCKPIT_GLASS: RGB = [0.022, 0.038, 0.068];
const WINDOW_BAND: RGB = [0.048, 0.068, 0.098];
const RADOME_TIP: RGB = [0.41, 0.44, 0.48];
const INTAKE_METAL: RGB = [0.38, 0.41, 0.46];
const CHROME_OLEO: RGB = [0.60, 0.63, 0.68];
const ALLOY_HUB: RGB = [0.42, 0.45, 0.50];
const FAN_BLADE: RGB = [0.055, 0.065, 0.085];
const CASCADE_DARK: RGB = [0.055, 0.062, 0.075];
const EXHAUST_DARK: RGB = [0.11, 0.12, 0.15];
const GEAR_STRUT: RGB = [0.27, 0.30, 0.34];
const TIRE_RUBBER: RGB = [0.030, 0.033, 0.038];
const SPOILER_TOP: RGB = [0.33, 0.36, 0.41];
const SPOILER_DARK: RGB = [0.11, 0.13, 0.16];
const FLAP_SILVER: RGB = [0.34, 0.37, 0.42];
const COCKPIT_TRIM: RGB = [0.055, 0.062, 0.076];

interface WingSection {
  x: number;
  y: number;
  zLead: number;
  zTrail: number;
  thick: number;
}

interface FinSection {
  y: number;
  zLead: number;
  zTrail: number;
  halfThick: number;
}

/** Shared Boeing 787-8 supercritical wing loft stations (positive X half-span; mirrored for -X). */
const WING_STATIONS: readonly WingSection[] = [
  { x: 2.2, y: -1.45, zLead: -7.5, zTrail: 4.1, thick: 1.48 },
  { x: 5.6, y: -1.16, zLead: -6.1, zTrail: 4.2, thick: 1.24 },
  { x: 9.8, y: -0.72, zLead: -4.0, zTrail: 4.5, thick: 0.96 },
  { x: 14.8, y: -0.08, zLead: -1.4, zTrail: 5.3, thick: 0.74 },
  { x: 19.6, y: 0.68, zLead: 1.3, zTrail: 6.5, thick: 0.54 },
  { x: 23.8, y: 1.48, zLead: 3.7, zTrail: 7.7, thick: 0.40 },
  { x: 27.6, y: 2.42, zLead: 6.2, zTrail: 9.1, thick: 0.27 },
  { x: 30.1, y: 3.28, zLead: 9.3, zTrail: 10.4, thick: 0.14 },
];

const HSTAB_STATIONS: readonly WingSection[] = [
  { x: 0.9, y: 1.08, zLead: 19.8, zTrail: 25.0, thick: 0.56 },
  { x: 5.6, y: 1.58, zLead: 22.6, zTrail: 26.2, thick: 0.34 },
  { x: 10.1, y: 2.12, zLead: 25.8, zTrail: 27.6, thick: 0.16 },
];

const VFIN_STATIONS: readonly FinSection[] = [
  { y: 1.35, zLead: 16.5, zTrail: 24.8, halfThick: 0.54 },
  { y: 3.4, zLead: 19.2, zTrail: 25.4, halfThick: 0.44 },
  { y: 7.8, zLead: 22.4, zTrail: 26.8, halfThick: 0.32 },
  { y: 12.6, zLead: 25.8, zTrail: 28.2, halfThick: 0.20 },
  { y: 14.0, zLead: 26.8, zTrail: 28.5, halfThick: 0.12 },
];

/** Exact 6-panel spoiler layout per wing (3 inboard + 3 outboard separated by engine pylon & panel seams). */
const SPOILER_SPANS: readonly { x0: number; x1: number; outboard: boolean }[] = [
  { x0: 3.85, x1: 5.45, outboard: false },
  { x0: 5.75, x1: 7.50, outboard: false },
  { x0: 7.80, x1: 9.35, outboard: false },
  { x0: 11.70, x1: 14.00, outboard: true },
  { x0: 14.30, x1: 16.90, outboard: true },
  { x0: 17.20, x1: 19.85, outboard: true },
];

const AIRFOIL_UPPER: readonly [number, number][] = [
  [0.0, 0.0],
  [0.03, 0.25],
  [0.14, 0.49],
  [0.32, 0.58],
  [0.54, 0.46],
  [0.78, 0.25],
  [1.0, 0.0],
];

const AIRFOIL_LOWER: readonly [number, number][] = [
  [0.0, 0.0],
  [0.04, -0.18],
  [0.16, -0.29],
  [0.36, -0.33],
  [0.66, -0.22],
  [1.0, 0.0],
];

function interpProfile(table: readonly [number, number][], u: number): number {
  const uc = clamp(u, 0, 1);
  for (let i = 0; i < table.length - 1; i++) {
    const [u0, v0] = table[i];
    const [u1, v1] = table[i + 1];
    if (uc <= u1 || i === table.length - 2) {
      const t = (uc - u0) / Math.max(1e-6, u1 - u0);
      return v0 + (v1 - v0) * t;
    }
  }
  return 0;
}

function sampleWingSections(stations: readonly WingSection[], absX: number): WingSection {
  if (absX <= stations[0].x) return stations[0];
  const last = stations[stations.length - 1];
  if (absX >= last.x) return last;
  for (let i = 0; i < stations.length - 1; i++) {
    const a = stations[i];
    const b = stations[i + 1];
    if (absX <= b.x) {
      const t = (absX - a.x) / Math.max(1e-6, b.x - a.x);
      return {
        x: absX,
        y: a.y + (b.y - a.y) * t,
        zLead: a.zLead + (b.zLead - a.zLead) * t,
        zTrail: a.zTrail + (b.zTrail - a.zTrail) * t,
        thick: a.thick + (b.thick - a.thick) * t,
      };
    }
  }
  return last;
}

function sampleFinSections(stations: readonly FinSection[], yVal: number): FinSection {
  if (yVal <= stations[0].y) return stations[0];
  const last = stations[stations.length - 1];
  if (yVal >= last.y) return last;
  for (let i = 0; i < stations.length - 1; i++) {
    const a = stations[i];
    const b = stations[i + 1];
    if (yVal <= b.y) {
      const t = (yVal - a.y) / Math.max(1e-6, b.y - a.y);
      return {
        y: yVal,
        zLead: a.zLead + (b.zLead - a.zLead) * t,
        zTrail: a.zTrail + (b.zTrail - a.zTrail) * t,
        halfThick: a.halfThick + (b.halfThick - a.halfThick) * t,
      };
    }
  }
  return last;
}

function wingSurfaceY(s: WingSection, u: number, upper: boolean): number {
  return s.y + interpProfile(upper ? AIRFOIL_UPPER : AIRFOIL_LOWER, u) * s.thick;
}

function wingChordZ(s: WingSection, u: number): number {
  return s.zLead + u * (s.zTrail - s.zLead);
}

// Surface shader classes stored in aSurf
const MAT_PAINT = 0;
const MAT_METAL = 1;
const MAT_GLASS = 2;
const MAT_CABIN = 3;
const MAT_RUBBER = 4;
const MAT_COCKPIT = 5;

// Vertex shader animation modes stored in aAnim.x
const ANIM_AIRFRAME: AnimVec4 = [0, 0, 0, 0];
const ANIM_RIGID: AnimVec4 = [1, 0, 0, 0];

/**
 * Tag a BufferGeometry with uniform color, shader surface class, and animation payload.
 * Preserves analytical smooth normals on curved indexed primitives (Sphere, Cylinder, Torus, Cone)
 * and crisp crease normals on boxes by computing normals BEFORE toNonIndexed().
 */
function tagGeo(
  raw: THREE.BufferGeometry,
  rgb: RGB,
  surf = MAT_PAINT,
  anim: AnimVec4 = ANIM_RIGID,
): THREE.BufferGeometry {
  if (raw.index && !raw.getAttribute('normal')) {
    raw.computeVertexNormals();
  }
  const geo = raw.index ? raw.toNonIndexed() : raw;
  if (geo !== raw) raw.dispose();
  if (geo.getAttribute('uv')) geo.deleteAttribute('uv');
  if (!geo.getAttribute('normal')) {
    geo.computeVertexNormals();
  }
  const count = geo.getAttribute('position').count;
  const col = new Float32Array(count * 3);
  const sf = new Float32Array(count);
  const an = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    col[i * 3] = rgb[0];
    col[i * 3 + 1] = rgb[1];
    col[i * 3 + 2] = rgb[2];
    sf[i] = surf;
    an[i * 4] = anim[0];
    an[i * 4 + 1] = anim[1];
    an[i * 4 + 2] = anim[2];
    an[i * 4 + 3] = anim[3];
  }
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aSurf', new THREE.BufferAttribute(sf, 1));
  geo.setAttribute('aAnim', new THREE.BufferAttribute(an, 4));
  return geo;
}

/** Add area-weighted triangle normal to 3 vertex normal accumulators. */
function accumTriNormal(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  c: readonly [number, number, number],
  na: [number, number, number],
  nb: [number, number, number],
  nc: [number, number, number],
) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
  const nx = aby * acz - abz * acy;
  const ny = abz * acx - abx * acz;
  const nz = abx * acy - aby * acx;
  na[0] += nx; na[1] += ny; na[2] += nz;
  nb[0] += nx; nb[1] += ny; nb[2] += nz;
  nc[0] += nx; nc[1] += ny; nc[2] += nz;
}

function normalizeVec3(v: [number, number, number]) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len > 1e-8) {
    v[0] /= len;
    v[1] /= len;
    v[2] /= len;
  } else {
    v[0] = 0; v[1] = 1; v[2] = 0;
  }
}

function flatNormal(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  c: readonly [number, number, number],
): [number, number, number] {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
  const n: [number, number, number] = [
    aby * acz - abz * acy,
    abz * acx - abx * acz,
    abx * acy - aby * acx,
  ];
  normalizeVec3(n);
  return n;
}

/**
 * Loft a streamlined supercritical airfoil across spanwise stations with smooth shared normals
 * across upper/lower camber & rounded leading edge, keeping a crisp crease at the trailing edge & tip cap.
 * Local space: -Z forward (nose), +Z aft (tail), +Y up, +X right.
 */
function buildAirfoil(
  sections: { x: number; y: number; zLead: number; zTrail: number; thick: number }[],
  rgb: RGB,
  surf = MAT_PAINT,
  anim: AnimVec4 = ANIM_AIRFRAME,
): THREE.BufferGeometry {
  // Split at trailing edge (index 0 = trailing upper, wraps around leading edge to index m-1 = trailing lower)
  // so leading edge is smooth while razor trailing edge keeps a clean sharp crease.
  const profile: readonly [number, number][] = [
    [1.0, 0.0],
    [0.78, 0.25],
    [0.54, 0.46],
    [0.32, 0.58],
    [0.14, 0.49],
    [0.03, 0.25],
    [0.0, 0.0],
    [0.04, -0.18],
    [0.16, -0.29],
    [0.36, -0.33],
    [0.66, -0.22],
    [1.0, 0.0],
  ];
  const m = profile.length;
  const nRings = sections.length;
  const rings = sections.map((s) => {
    const chord = s.zTrail - s.zLead;
    return profile.map(
      ([u, v]) => [s.x, s.y + v * s.thick, s.zLead + u * chord] as [number, number, number],
    );
  });
  const norms: [number, number, number][][] = Array.from({ length: nRings }, () =>
    Array.from({ length: m }, () => [0, 0, 0] as [number, number, number]),
  );

  // Accumulate smooth normals along shared vertices
  for (let i = 0; i < nRings - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
    const n0 = norms[i], n1 = norms[i + 1];
    const flip = sections[i + 1].x < sections[i].x;
    for (let k = 0; k < m - 1; k++) {
      const kn = k + 1;
      if (flip) {
        accumTriNormal(r0[k], r1[k], r1[kn], n0[k], n1[k], n1[kn]);
        accumTriNormal(r0[k], r1[kn], r0[kn], n0[k], n1[kn], n0[kn]);
      } else {
        accumTriNormal(r0[k], r1[kn], r1[k], n0[k], n1[kn], n1[k]);
        accumTriNormal(r0[k], r0[kn], r1[kn], n0[k], n0[kn], n1[kn]);
      }
    }
  }
  for (let i = 0; i < nRings; i++) {
    for (let k = 0; k < m; k++) normalizeVec3(norms[i][k]);
  }

  const pos: number[] = [];
  const nrm: number[] = [];
  const pushSmooth = (
    p: readonly [number, number, number],
    n: readonly [number, number, number],
  ) => {
    pos.push(p[0], p[1], p[2]);
    nrm.push(n[0], n[1], n[2]);
  };

  for (let i = 0; i < nRings - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
    const n0 = norms[i], n1 = norms[i + 1];
    const flip = sections[i + 1].x < sections[i].x;
    for (let k = 0; k < m - 1; k++) {
      const kn = k + 1;
      if (flip) {
        pushSmooth(r0[k], n0[k]); pushSmooth(r1[k], n1[k]); pushSmooth(r1[kn], n1[kn]);
        pushSmooth(r0[k], n0[k]); pushSmooth(r1[kn], n1[kn]); pushSmooth(r0[kn], n0[kn]);
      } else {
        pushSmooth(r0[k], n0[k]); pushSmooth(r1[kn], n1[kn]); pushSmooth(r1[k], n1[k]);
        pushSmooth(r0[k], n0[k]); pushSmooth(r0[kn], n0[kn]); pushSmooth(r1[kn], n1[kn]);
      }
    }
  }

  // Crisp tip cap
  const tip = rings[nRings - 1];
  const flipTip = sections[nRings - 1].x < sections[0].x;
  for (let k = 1; k < m - 2; k++) {
    const a = tip[0];
    const b = flipTip ? tip[k] : tip[k + 1];
    const c = flipTip ? tip[k + 1] : tip[k];
    const fn = flatNormal(a, b, c);
    pushSmooth(a, fn); pushSmooth(b, fn); pushSmooth(c, fn);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return tagGeo(geo, rgb, surf, anim);
}

/** Build swept vertical stabilizer lofted along Y (-Z forward, +Z aft) with smooth airfoil normals. */
function buildVerticalFin(
  sections: { y: number; zLead: number; zTrail: number; halfThick: number }[],
  rgb: RGB,
  anim: AnimVec4 = ANIM_AIRFRAME,
): THREE.BufferGeometry {
  const profile: readonly [number, number][] = [
    [1.0, 0.0],
    [0.74, 0.62],
    [0.46, 1.0],
    [0.18, 0.88],
    [0.0, 0.0],
    [0.18, -0.88],
    [0.46, -1.0],
    [0.74, -0.62],
    [1.0, 0.0],
  ];
  const m = profile.length;
  const nRings = sections.length;
  const rings = sections.map((s) => {
    const chord = s.zTrail - s.zLead;
    return profile.map(
      ([u, v]) => [v * s.halfThick, s.y, s.zLead + u * chord] as [number, number, number],
    );
  });
  const norms: [number, number, number][][] = Array.from({ length: nRings }, () =>
    Array.from({ length: m }, () => [0, 0, 0] as [number, number, number]),
  );

  for (let i = 0; i < nRings - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
    const n0 = norms[i], n1 = norms[i + 1];
    for (let k = 0; k < m - 1; k++) {
      const kn = k + 1;
      accumTriNormal(r0[k], r1[kn], r1[k], n0[k], n1[kn], n1[k]);
      accumTriNormal(r0[k], r0[kn], r1[kn], n0[k], n0[kn], n1[kn]);
    }
  }
  for (let i = 0; i < nRings; i++) {
    for (let k = 0; k < m; k++) normalizeVec3(norms[i][k]);
  }

  const pos: number[] = [];
  const nrm: number[] = [];
  const pushSmooth = (p: readonly [number, number, number], n: readonly [number, number, number]) => {
    pos.push(p[0], p[1], p[2]);
    nrm.push(n[0], n[1], n[2]);
  };
  for (let i = 0; i < nRings - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
    const n0 = norms[i], n1 = norms[i + 1];
    for (let k = 0; k < m - 1; k++) {
      const kn = k + 1;
      pushSmooth(r0[k], n0[k]); pushSmooth(r1[kn], n1[kn]); pushSmooth(r1[k], n1[k]);
      pushSmooth(r0[k], n0[k]); pushSmooth(r0[kn], n0[kn]); pushSmooth(r1[kn], n1[kn]);
    }
  }
  const tip = rings[nRings - 1];
  for (let k = 1; k < m - 2; k++) {
    const a = tip[0], b = tip[k], c = tip[k + 1];
    const fn = flatNormal(a, b, c);
    pushSmooth(a, fn); pushSmooth(b, fn); pushSmooth(c, fn);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return tagGeo(geo, rgb, MAT_PAINT, anim);
}

/** Build a smoothly contoured lofted axisymmetric barrel (e.g. GEnx fan cowling) along Z. */
function buildSmoothLoftTube(
  stations: readonly [number, number][], // [z, radius]
  segs: number,
  rgb: RGB,
  surf = MAT_PAINT,
  anim: AnimVec4 = ANIM_AIRFRAME,
): THREE.BufferGeometry {
  const nRings = stations.length;
  const rings: [number, number, number][][] = stations.map(([z, r]) => {
    const pts: [number, number, number][] = [];
    for (let k = 0; k < segs; k++) {
      const a = (k / segs) * Math.PI * 2;
      pts.push([Math.cos(a) * r, Math.sin(a) * r, z]);
    }
    return pts;
  });
  const norms: [number, number, number][][] = Array.from({ length: nRings }, () =>
    Array.from({ length: segs }, () => [0, 0, 0] as [number, number, number]),
  );

  for (let i = 0; i < nRings - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
    const n0 = norms[i], n1 = norms[i + 1];
    for (let k = 0; k < segs; k++) {
      const kn = (k + 1) % segs;
      accumTriNormal(r0[k], r0[kn], r1[kn], n0[k], n0[kn], n1[kn]);
      accumTriNormal(r0[k], r1[kn], r1[k], n0[k], n1[kn], n1[k]);
    }
  }
  for (let i = 0; i < nRings; i++) {
    for (let k = 0; k < segs; k++) normalizeVec3(norms[i][k]);
  }

  const pos: number[] = [];
  const nrm: number[] = [];
  const pushSmooth = (p: readonly [number, number, number], n: readonly [number, number, number]) => {
    pos.push(p[0], p[1], p[2]);
    nrm.push(n[0], n[1], n[2]);
  };
  for (let i = 0; i < nRings - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
    const n0 = norms[i], n1 = norms[i + 1];
    for (let k = 0; k < segs; k++) {
      const kn = (k + 1) % segs;
      pushSmooth(r0[k], n0[k]); pushSmooth(r0[kn], n0[kn]); pushSmooth(r1[kn], n1[kn]);
      pushSmooth(r0[k], n0[k]); pushSmooth(r1[kn], n1[kn]); pushSmooth(r1[k], n1[k]);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return tagGeo(geo, rgb, surf, anim);
}

/**
 * Build iconic Boeing 787 GEnx serrated chevron nozzle (smooth barrel + triangular sawtooth aft rim).
 * Extends from z = zFront to z = zRear with `numChevrons` scalloped teeth extending to `zRear + toothLen`.
 */
function buildChevronNozzle(
  rFront: number,
  rRear: number,
  zFront: number,
  zRear: number,
  numChevrons: number,
  toothLen: number,
  rgb: RGB,
  surf: number,
  anim: AnimVec4,
): THREE.BufferGeometry {
  const segs = numChevrons * 2;
  const rMid = (rFront + rRear) * 0.5 + (rFront - rRear) * 0.08;
  const zMid = (zFront + zRear) * 0.5;
  const barrel = buildSmoothLoftTube(
    [
      [zFront, rFront],
      [zMid, rMid],
      [zRear, rRear],
    ],
    segs,
    rgb,
    surf,
    anim,
  );

  // Serrated chevron triangular teeth protruding aft along +Z with authentic slight inward acoustic pinch
  const pos: number[] = [];
  const nrm: number[] = [];
  const rTip = rRear * 0.945;
  const zTip = zRear + toothLen;
  for (let i = 0; i < numChevrons; i++) {
    const a0 = ((i * 2) / segs) * Math.PI * 2;
    const aMid = ((i * 2 + 1) / segs) * Math.PI * 2;
    const a1 = ((i * 2 + 2) / segs) * Math.PI * 2;
    const p0: [number, number, number] = [Math.cos(a0) * rRear, Math.sin(a0) * rRear, zRear];
    const p1: [number, number, number] = [Math.cos(a1) * rRear, Math.sin(a1) * rRear, zRear];
    const pTip: [number, number, number] = [Math.cos(aMid) * rTip, Math.sin(aMid) * rTip, zTip];
    const n0: [number, number, number] = [Math.cos(a0), Math.sin(a0), 0.14];
    const n1: [number, number, number] = [Math.cos(a1), Math.sin(a1), 0.14];
    const nTip: [number, number, number] = [Math.cos(aMid), Math.sin(aMid), 0.22];
    normalizeVec3(n0);
    normalizeVec3(n1);
    normalizeVec3(nTip);
    pos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], pTip[0], pTip[1], pTip[2]);
    nrm.push(n0[0], n0[1], n0[2], n1[0], n1[1], n1[2], nTip[0], nTip[1], nTip[2]);
  }
  const teeth = new THREE.BufferGeometry();
  teeth.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  teeth.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  const taggedTeeth = tagGeo(teeth, rgb, surf, anim);

  const merged = mergeGeometries([barrel, taggedTeeth]);
  barrel.dispose();
  taggedTeeth.dispose();
  return merged;
}

/** Build dark exposed thrust-reverser cascade vane ring visible underneath translating aft cowling. */
function buildCascadeVaneRing(
  ex: number,
  ey: number,
  ez: number,
  anim: AnimVec4 = ANIM_AIRFRAME,
): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // Dark core bypass duct barrel inside translating sleeve
  const duct = new THREE.CylinderGeometry(1.30, 1.38, 1.65, 20, 1, true);
  duct.rotateX(Math.PI / 2);
  duct.translate(ex, ey, ez + 1.02);
  parts.push(tagGeo(duct, CASCADE_DARK, MAT_METAL, anim));

  // Front & rear cascade frame rings + 14 angled louvered cascade vane ribs around perimeter
  for (const rz of [0.35, 1.60]) {
    const ring = new THREE.TorusGeometry(1.40, 0.055, 6, 20);
    ring.translate(ex, ey, ez + rz);
    parts.push(tagGeo(ring, EXHAUST_DARK, MAT_METAL, anim));
  }
  const vaneCount = 14;
  for (let i = 0; i < vaneCount; i++) {
    const a = (i / vaneCount) * Math.PI * 2;
    const rib = new THREE.BoxGeometry(0.055, 0.16, 1.18);
    rib.translate(0, 1.38, 0);
    rib.rotateZ(a);
    rib.translate(ex, ey, ez + 0.98);
    parts.push(tagGeo(rib, EXHAUST_DARK, MAT_METAL, anim));
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build a smooth bevel-profiled aircraft tire with recessed alloy wheel rim & lug detail so spin reads crisply. */
function buildDetailedTire(
  radius: number,
  width: number,
  cx: number,
  cy: number,
  cz: number,
  anim: AnimVec4,
): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const segs = 16;
  const hw = width * 0.5;
  const bevelW = width * 0.34;
  const rInner = radius * 0.50;
  const rShoulder = radius * 0.93;

  // Profiled tire casing (revolved along X axle)
  const tireStations: [number, number][] = [
    [-hw, rInner],
    [-hw, rShoulder],
    [-bevelW, radius],
    [bevelW, radius],
    [hw, rShoulder],
    [hw, rInner],
  ];
  const tread = buildSmoothLoftTube(tireStations, segs, TIRE_RUBBER, MAT_RUBBER, anim);
  tread.rotateY(Math.PI / 2);
  tread.translate(cx, cy, cz);
  parts.push(tread);

  // Recessed metallic alloy wheel hub cylinder
  const hub = new THREE.CylinderGeometry(rInner * 1.02, rInner * 1.02, width * 0.86, 12);
  hub.rotateZ(Math.PI / 2);
  hub.translate(cx, cy, cz);
  parts.push(tagGeo(hub, ALLOY_HUB, MAT_METAL, anim));

  // Crossed brake/hub spoke bar on outer rim faces so high-speed tire rotation is visually legible
  const spokeA = new THREE.BoxGeometry(width * 0.92, rInner * 1.55, rInner * 0.28);
  spokeA.translate(cx, cy, cz);
  parts.push(tagGeo(spokeA, GEAR_STRUT, MAT_METAL, anim));

  const spokeB = new THREE.BoxGeometry(width * 0.92, rInner * 0.28, rInner * 1.55);
  spokeB.translate(cx, cy, cz);
  parts.push(tagGeo(spokeB, GEAR_STRUT, MAT_METAL, anim));

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Hero-grade Boeing 787-8 Dreamliner static airframe (-Z nose .. +Z tail, 56.7 m × 60.1 m span).
 * Smooth 32-segment double-bubble fuselage with seamless shared normals, 4-pane cockpit glazing,
 * oversized 787 passenger window belt, supercritical swept wings with raked wingtips, twin GEnx
 * nacelles with exposed cascade vane rings & serrated chevron nozzles, and swept tailfin.
 */
function buildStaticAirframe(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // 1. Sleek 32-segment double-bubble Boeing 787-8 fuselage (z = -28.38 nose .. +28.45 APU tailcone)
  const stations: readonly [number, number, number][] = [
    [-28.38, 0.04, -0.62],
    [-28.08, 0.42, -0.60],
    [-27.55, 0.88, -0.55],
    [-26.65, 1.42, -0.45],
    [-25.45, 1.92, -0.32],
    [-23.95, 2.34, -0.18],
    [-22.10, 2.66, -0.06],
    [-19.60, 2.86, 0.0],
    [-15.00, 2.90, 0.0],
    [-6.00, 2.90, 0.0],
    [3.50, 2.90, 0.0],
    [9.80, 2.84, 0.03],
    [14.60, 2.60, 0.20],
    [18.80, 2.20, 0.46],
    [22.40, 1.66, 0.74],
    [25.60, 1.02, 1.02],
    [27.60, 0.54, 1.20],
    [28.45, 0.28, 1.28],
  ];
  const radSegs = 32;
  const nRings = stations.length;
  const ringVerts: [number, number, number, number, number][][] = stations.map(([z, r, yc]) => {
    const pts: [number, number, number, number, number][] = [];
    for (let k = 0; k < radSegs; k++) {
      const a = (k / radSegs) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      // Subtle 787 double-bubble cross-section (slightly fuller upper cabin cheeks)
      const ovalY = sa > 0 ? 1.06 : 1.03;
      pts.push([ca * r, yc + sa * r * ovalY, z, sa, ca]);
    }
    return pts;
  });

  // Compute smooth seamless normals on the shared (i, k) fuselage grid BEFORE emitting per-quad livery colors
  const ringNorms: [number, number, number][][] = Array.from({ length: nRings }, () =>
    Array.from({ length: radSegs }, () => [0, 0, 0] as [number, number, number]),
  );
  for (let i = 0; i < nRings - 1; i++) {
    const r0 = ringVerts[i], r1 = ringVerts[i + 1];
    const n0 = ringNorms[i], n1 = ringNorms[i + 1];
    for (let k = 0; k < radSegs; k++) {
      const kn = (k + 1) % radSegs;
      const a0: [number, number, number] = [r0[k][0], r0[k][1], r0[k][2]];
      const a1: [number, number, number] = [r0[kn][0], r0[kn][1], r0[kn][2]];
      const b0: [number, number, number] = [r1[k][0], r1[k][1], r1[k][2]];
      const b1: [number, number, number] = [r1[kn][0], r1[kn][1], r1[kn][2]];
      accumTriNormal(a0, a1, b1, n0[k], n0[kn], n1[kn]);
      accumTriNormal(a0, b1, b0, n0[k], n1[kn], n1[k]);
    }
  }
  for (let i = 0; i < nRings; i++) {
    for (let k = 0; k < radSegs; k++) {
      if (i === 0) {
        ringNorms[i][k] = [0, 0, -1];
      } else {
        normalizeVec3(ringNorms[i][k]);
      }
    }
  }

  const fPos: number[] = [];
  const fNrm: number[] = [];
  const fCol: number[] = [];
  const fSurf: number[] = [];
  const fAnim: number[] = [];

  for (let i = 0; i < nRings - 1; i++) {
    const zMid = 0.5 * (stations[i][0] + stations[i + 1][0]);
    const r0 = ringVerts[i], r1 = ringVerts[i + 1];
    const n0 = ringNorms[i], n1 = ringNorms[i + 1];
    for (let k = 0; k < radSegs; k++) {
      const kn = (k + 1) % radSegs;
      const a0 = r0[k], a1 = r0[kn], b0 = r1[k], b1 = r1[kn];
      const na0 = n0[k], na1 = n0[kn], nb0 = n1[k], nb1 = n1[kn];
      const sinAvg = 0.25 * (a0[3] + a1[3] + b0[3] + b1[3]);
      let rgb: RGB = FUSE_WHITE;
      let surf = MAT_PAINT;
      if (zMid < -26.9) {
        rgb = RADOME_TIP;
      } else if (zMid > -25.4 && zMid < -22.0 && sinAvg > 0.14 && sinAvg < 0.66) {
        rgb = COCKPIT_GLASS;
        surf = MAT_GLASS;
      } else if (zMid > -20.5 && zMid < 15.8 && sinAvg > 0.08 && sinAvg < 0.33) {
        rgb = WINDOW_BAND;
        surf = MAT_CABIN;
      } else if (zMid > -21.5 && zMid < 17.8 && sinAvg > -0.06 && sinAvg <= 0.08) {
        rgb = LIVERY_NAVY;
      } else if (zMid > -20.2 && zMid < 18.6 && sinAvg > -0.14 && sinAvg <= -0.06) {
        rgb = LIVERY_CYAN;
      } else if (sinAvg < -0.34) {
        rgb = FUSE_BELLY;
      }
      const verts: readonly [
        readonly [number, number, number, number, number],
        readonly [number, number, number],
      ][] = [
        [a0, na0], [a1, na1], [b1, nb1],
        [a0, na0], [b1, nb1], [b0, nb0],
      ];
      for (const [v, vn] of verts) {
        fPos.push(v[0], v[1], v[2]);
        fNrm.push(vn[0], vn[1], vn[2]);
        fCol.push(rgb[0], rgb[1], rgb[2]);
        fSurf.push(surf);
        fAnim.push(0, 0, 0, 0);
      }
    }
  }
  const fuseGeo = new THREE.BufferGeometry();
  fuseGeo.setAttribute('position', new THREE.Float32BufferAttribute(fPos, 3));
  fuseGeo.setAttribute('normal', new THREE.Float32BufferAttribute(fNrm, 3));
  fuseGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(fCol, 3));
  fuseGeo.setAttribute('aSurf', new THREE.Float32BufferAttribute(fSurf, 1));
  fuseGeo.setAttribute('aAnim', new THREE.Float32BufferAttribute(fAnim, 4));
  parts.push(fuseGeo);

  // APU exhaust tailcone stub
  const apuPipe = new THREE.CylinderGeometry(0.18, 0.24, 0.55, 12);
  apuPipe.rotateX(Math.PI / 2);
  apuPipe.translate(0, 1.28, 28.62);
  parts.push(tagGeo(apuPipe, EXHAUST_DARK, MAT_METAL, ANIM_AIRFRAME));

  // Aerodynamic wing-to-body belly fairing
  const fairing = new THREE.SphereGeometry(3.26, 18, 12);
  fairing.scale(1.06, 0.55, 3.68);
  fairing.translate(0, -1.84, -0.4);
  parts.push(tagGeo(fairing, FUSE_BELLY, MAT_PAINT, ANIM_AIRFRAME));

  // Dorsal Satcom radome & VHF blade antennas
  const satcom = new THREE.SphereGeometry(0.95, 12, 8);
  satcom.scale(0.64, 0.40, 2.65);
  satcom.translate(0, 3.04, 5.5);
  parts.push(tagGeo(satcom, FUSE_WHITE, MAT_PAINT, ANIM_AIRFRAME));

  const ant1 = new THREE.BoxGeometry(0.09, 0.68, 0.85);
  ant1.translate(0, 3.24, -10.5);
  parts.push(tagGeo(ant1, FUSE_WHITE, MAT_PAINT, ANIM_AIRFRAME));

  const ant2 = new THREE.BoxGeometry(0.08, 0.52, 0.68);
  ant2.translate(0, 3.16, 11.2);
  parts.push(tagGeo(ant2, FUSE_WHITE, MAT_PAINT, ANIM_AIRFRAME));

  // 2. Signature Boeing 787-8 swept supercritical wings with compound sweep & raked wingtips
  for (const side of [-1, 1] as const) {
    parts.push(
      buildAirfoil(
        WING_STATIONS.map((s) => ({ ...s, x: side * s.x })),
        WING_SILVER,
        MAT_PAINT,
        ANIM_AIRFRAME,
      ),
    );

    // Dark recessed hydraulic spoiler bays flush on upper wing skin (concealed when spoilers stowed, revealed when deployed)
    {
      const bayPos: number[] = [];
      const bayNrm: number[] = [];
      for (const sp of SPOILER_SPANS) {
        const s0 = sampleWingSections(WING_STATIONS, sp.x0 + 0.06);
        const s1 = sampleWingSections(WING_STATIONS, sp.x1 - 0.06);
        const x0 = side * (sp.x0 + 0.06);
        const x1 = side * (sp.x1 - 0.06);
        const u0 = 0.575;
        const u1 = 0.745;
        const p00: [number, number, number] = [x0, wingSurfaceY(s0, u0, true) + 0.008, wingChordZ(s0, u0)];
        const p10: [number, number, number] = [x1, wingSurfaceY(s1, u0, true) + 0.008, wingChordZ(s1, u0)];
        const p11: [number, number, number] = [x1, wingSurfaceY(s1, u1, true) + 0.008, wingChordZ(s1, u1)];
        const p01: [number, number, number] = [x0, wingSurfaceY(s0, u1, true) + 0.008, wingChordZ(s0, u1)];
        const fn = side > 0 ? flatNormal(p00, p01, p11) : flatNormal(p00, p11, p01);
        const tri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
          bayPos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
          bayNrm.push(fn[0], fn[1], fn[2], fn[0], fn[1], fn[2], fn[0], fn[1], fn[2]);
        };
        if (side > 0) {
          tri(p00, p01, p11);
          tri(p00, p11, p10);
        } else {
          tri(p00, p11, p01);
          tri(p00, p10, p11);
        }
      }
      const bayGeo = new THREE.BufferGeometry();
      bayGeo.setAttribute('position', new THREE.Float32BufferAttribute(bayPos, 3));
      bayGeo.setAttribute('normal', new THREE.Float32BufferAttribute(bayNrm, 3));
      parts.push(tagGeo(bayGeo, CASCADE_DARK, MAT_METAL, ANIM_AIRFRAME));
    }

    // Flap track fairing canoes aligned directly beneath the inboard & outboard Fowler flap rails (4 per wing!)
    for (const fx of [5.4, 8.9, 13.8, 19.6] as const) {
      const s = sampleWingSections(WING_STATIONS, fx);
      const chord = s.zTrail - s.zLead;
      const fy = wingSurfaceY(s, 0.84, false) - 0.22;
      const fz = wingChordZ(s, 0.89);
      const flen = Math.max(2.1, chord * 0.36);
      const canoe = new THREE.SphereGeometry(0.28, 10, 6);
      canoe.scale(0.80, 0.84, flen / 0.56);
      canoe.translate(side * fx, fy, fz);
      parts.push(tagGeo(canoe, WING_SILVER, MAT_PAINT, ANIM_AIRFRAME));
    }

    // 3. Twin GEnx-1B High-Bypass Turbofan Engines on sculpted airfoil pylons (-Z intake, +Z chevron exhaust)
    const ex = side * 9.8, ey = -2.10, ez = -4.6;
    const pylon = buildVerticalFin(
      [
        { y: ey + 0.55, zLead: ez - 0.8, zTrail: ez + 4.4, halfThick: 0.34 },
        { y: ey + 1.55, zLead: ez - 0.2, zTrail: ez + 4.9, halfThick: 0.32 },
        { y: ey + 2.35, zLead: ez + 0.8, zTrail: ez + 5.2, halfThick: 0.28 },
      ],
      WING_SILVER,
      ANIM_AIRFRAME,
    );
    pylon.translate(ex, 0, 0);
    parts.push(pylon);

    // Contoured streamlined front fan cowling (smooth aerodynamic curve)
    const cowl = buildSmoothLoftTube(
      [
        [ez - 2.18, 1.50],
        [ez - 1.68, 1.66],
        [ez - 0.60, 1.70],
        [ez + 0.38, 1.62],
      ],
      24,
      FUSE_WHITE,
      MAT_PAINT,
      ANIM_AIRFRAME,
    );
    cowl.translate(ex, ey, 0);
    parts.push(cowl);

    // Polished metallic titanium intake lip ring
    const lip = new THREE.TorusGeometry(1.52, 0.17, 10, 24);
    lip.translate(ex, ey, ez - 2.16);
    parts.push(tagGeo(lip, INTAKE_METAL, MAT_METAL, ANIM_AIRFRAME));

    // Inner dark acoustic intake throat barrel
    const throat = new THREE.CylinderGeometry(1.42, 1.44, 1.55, 20, 1, true);
    throat.rotateX(Math.PI / 2);
    throat.translate(ex, ey, ez - 1.28);
    parts.push(tagGeo(throat, EXHAUST_DARK, MAT_METAL, ANIM_AIRFRAME));

    // Exposed dark thrust-reverser cascade vane ring (revealed when translating cowl slides aft!)
    parts.push(buildCascadeVaneRing(ex, ey, ez, ANIM_AIRFRAME));

    // 787 GEnx inner core exhaust serrated chevron nozzle & center plug cone
    const coreNozzle = buildChevronNozzle(
      1.16,
      0.78,
      ez + 1.75,
      ez + 3.85,
      10,
      0.52,
      EXHAUST_DARK,
      MAT_METAL,
      ANIM_AIRFRAME,
    );
    coreNozzle.translate(ex, ey, 0);
    parts.push(coreNozzle);

    const plug = new THREE.ConeGeometry(0.46, 1.65, 16);
    plug.rotateX(Math.PI / 2);
    plug.translate(ex, ey, ez + 4.45);
    parts.push(tagGeo(plug, INTAKE_METAL, MAT_METAL, ANIM_AIRFRAME));

    // 4. Swept tapered horizontal stabilizers (20.2 m span, z >= 19.8 stays rigid under wing flex)
    parts.push(
      buildAirfoil(
        HSTAB_STATIONS.map((s) => ({ ...s, x: side * s.x })),
        WING_SILVER,
        MAT_PAINT,
        ANIM_AIRFRAME,
      ),
    );
  }

  // 5. Sculpted swept vertical stabilizer (tailfin, deep navy + diagonal cyan livery accent)
  parts.push(
    buildVerticalFin(
      VFIN_STATIONS.map((s) => ({ ...s })),
      LIVERY_NAVY,
      ANIM_AIRFRAME,
    ),
  );
  parts.push(
    buildVerticalFin(
      [
        { y: 2.2, zLead: 18.0, zTrail: 20.6, halfThick: 0.54 },
        { y: 7.5, zLead: 22.0, zTrail: 24.4, halfThick: 0.38 },
        { y: 12.2, zLead: 25.4, zTrail: 27.2, halfThick: 0.24 },
      ],
      LIVERY_CYAN,
      ANIM_AIRFRAME,
    ),
  );

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build a spinning GEnx 18-blade composite turbofan rotor disc + spiral spinner nose cone. */
function buildTurbofanRotor(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const cone = new THREE.ConeGeometry(0.42, 0.96, 16);
  cone.rotateX(-Math.PI / 2);
  cone.translate(0, 0, -0.36);
  parts.push(tagGeo(cone, FAN_BLADE, MAT_METAL, ANIM_RIGID));

  const tipCap = new THREE.ConeGeometry(0.16, 0.32, 12);
  tipCap.rotateX(-Math.PI / 2);
  tipCap.translate(0, 0, -0.74);
  parts.push(tagGeo(tipCap, FUSE_WHITE, MAT_PAINT, ANIM_RIGID));

  const blades = 18;
  for (let i = 0; i < blades; i++) {
    const a = (i / blades) * Math.PI * 2;
    const blade = new THREE.BoxGeometry(0.20, 1.06, 0.055);
    blade.rotateY(0.42);
    blade.translate(0, 0.78, 0);
    blade.rotateZ(a);
    parts.push(tagGeo(blade, FAN_BLADE, MAT_METAL, ANIM_RIGID));
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build a translating GEnx thrust-reverser aft cowling sleeve with signature 787 serrated chevrons! */
function buildReverserSleeve(): THREE.BufferGeometry {
  return buildChevronNozzle(1.62, 1.44, -0.82, 0.86, 12, 0.56, FUSE_WHITE, MAT_PAINT, ANIM_RIGID);
}

/**
 * Helper: build a swept, tapered airfoil-wedge control surface along span stations `xs`
 * with per-vertex `aAnim` payload so every vertex hinges around its exact swept hinge line
 * and flexes seamlessly with `uWingFlex`!
 */
function buildSweptTrailingWedge(
  stations: readonly WingSection[],
  xs: readonly number[],
  side: -1 | 1,
  uLead: number,
  uTrail: number,
  upperOffsetY: number,
  lowerOffsetY: number,
  rgb: RGB,
  animForStation: (s: WingSection, side: -1 | 1) => AnimVec4,
): THREE.BufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const col: number[] = [];
  const surf: number[] = [];
  const anim: number[] = [];

  const pushTri = (
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    a0: AnimVec4,
    a1: AnimVec4,
    a2: AnimVec4,
    cRgb: RGB,
  ) => {
    const fn = flatNormal(p0, p1, p2);
    pos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
    nrm.push(fn[0], fn[1], fn[2], fn[0], fn[1], fn[2], fn[0], fn[1], fn[2]);
    col.push(cRgb[0], cRgb[1], cRgb[2], cRgb[0], cRgb[1], cRgb[2], cRgb[0], cRgb[1], cRgb[2]);
    surf.push(MAT_PAINT, MAT_PAINT, MAT_PAINT);
    anim.push(a0[0], a0[1], a0[2], a0[3], a1[0], a1[1], a1[2], a1[3], a2[0], a2[1], a2[2], a2[3]);
  };

  // 4-point airfoil wedge per station: [leadUpper, trailEdge, leadLower, leadMid]
  const uMid = uLead + (uTrail - uLead) * 0.42;
  const rings = xs.map((ax) => {
    const s = sampleWingSections(stations, ax);
    const sx = side * ax;
    const z0 = wingChordZ(s, uLead);
    const zM = wingChordZ(s, uMid);
    const z1 = wingChordZ(s, uTrail);
    const yUp0 = wingSurfaceY(s, uLead, true) + upperOffsetY;
    const yLo0 = wingSurfaceY(s, uLead, false) + lowerOffsetY;
    const yUpM = wingSurfaceY(s, uMid, true) + upperOffsetY * 0.6;
    const yLoM = wingSurfaceY(s, uMid, false) + lowerOffsetY * 0.6;
    const yT = wingSurfaceY(s, clamp(uTrail, 0, 1), true) + (upperOffsetY + lowerOffsetY) * 0.25;
    return {
      a: animForStation(s, side),
      pts: [
        [sx, yUp0, z0] as [number, number, number],
        [sx, yUpM, zM] as [number, number, number],
        [sx, yT, z1] as [number, number, number],
        [sx, yLoM, zM] as [number, number, number],
        [sx, yLo0, z0] as [number, number, number],
      ],
    };
  });

  const m = 5;
  for (let i = 0; i < rings.length - 1; i++) {
    const r0 = rings[i];
    const r1 = rings[i + 1];
    for (let k = 0; k < m; k++) {
      const kn = (k + 1) % m;
      const faceCol = k === 4 ? SPOILER_DARK : rgb;
      if (side > 0) {
        pushTri(r0.pts[k], r0.pts[kn], r1.pts[kn], r0.a, r0.a, r1.a, faceCol);
        pushTri(r0.pts[k], r1.pts[kn], r1.pts[k], r0.a, r1.a, r1.a, faceCol);
      } else {
        pushTri(r0.pts[k], r1.pts[kn], r0.pts[kn], r0.a, r1.a, r0.a, faceCol);
        pushTri(r0.pts[k], r1.pts[k], r1.pts[kn], r0.a, r1.a, r1.a, faceCol);
      }
    }
  }

  // End caps
  for (const endIdx of [0, rings.length - 1]) {
    const r = rings[endIdx];
    const invert = (endIdx === 0) !== (side > 0);
    for (let k = 1; k < m - 1; k++) {
      if (invert) pushTri(r.pts[0], r.pts[k + 1], r.pts[k], r.a, r.a, r.a, SPOILER_DARK);
      else pushTri(r.pts[0], r.pts[k], r.pts[k + 1], r.a, r.a, r.a, SPOILER_DARK);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));
  geo.setAttribute('aSurf', new THREE.Float32BufferAttribute(surf, 1));
  geo.setAttribute('aAnim', new THREE.Float32BufferAttribute(anim, 4));
  return geo;
}

/** Build swept, tapered, flexing 787 Fowler flaps (inboard flap + flaperon + outboard flap, both wings, 1 draw call). */
function buildFlapsGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const segments: readonly { xs: readonly number[]; uLead: number; uTrail: number; trackScale: number }[] = [
    { xs: [3.15, 5.6, 9.25], uLead: 0.77, uTrail: 0.996, trackScale: 1.0 }, // Inboard Fowler flap
    { xs: [9.65, 11.25], uLead: 0.79, uTrail: 0.996, trackScale: 0.44 }, // High-speed flaperon behind GEnx
    { xs: [11.6, 14.8, 19.6, 21.1], uLead: 0.77, uTrail: 0.996, trackScale: 1.0 }, // Outboard Fowler flap
  ];
  for (const side of [-1, 1] as const) {
    for (const seg of segments) {
      parts.push(
        buildSweptTrailingWedge(
          WING_STATIONS,
          seg.xs,
          side,
          seg.uLead,
          seg.uTrail,
          -0.026,
          0.008,
          FLAP_SILVER,
          (s) => {
            const chord = s.zTrail - s.zLead;
            const hy = wingSurfaceY(s, seg.uLead, false) * 0.65 + s.y * 0.35;
            const hz = wingChordZ(s, seg.uLead);
            const slide = clamp(chord * 0.145 * seg.trackScale, 0.35, 1.48);
            return [8, hy, hz, slide];
          },
        ),
      );
    }
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build 6 segmented tapered swept spoiler panels per wing conforming flush to the upper wing skin (1 draw call). */
function buildSpoilersGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const col: number[] = [];
  const surf: number[] = [];
  const anim: number[] = [];

  const pushQuad = (
    p00: readonly [number, number, number],
    p10: readonly [number, number, number],
    p11: readonly [number, number, number],
    p01: readonly [number, number, number],
    a0: AnimVec4,
    a1: AnimVec4,
    cRgb: RGB,
  ) => {
    const fn = flatNormal(p00, p10, p11);
    const emit = (p: readonly [number, number, number], a: AnimVec4) => {
      pos.push(p[0], p[1], p[2]);
      nrm.push(fn[0], fn[1], fn[2]);
      col.push(cRgb[0], cRgb[1], cRgb[2]);
      surf.push(MAT_PAINT);
      anim.push(a[0], a[1], a[2], a[3]);
    };
    emit(p00, a0); emit(p10, a1); emit(p11, a1);
    emit(p00, a0); emit(p11, a1); emit(p01, a0);
  };

  const uLead = 0.56;
  const uTrail = 0.755;
  const botOff = 0.020;
  const topOff = 0.062;

  for (const side of [-1, 1] as const) {
    for (const sp of SPOILER_SPANS) {
      const s0 = sampleWingSections(WING_STATIONS, sp.x0);
      const s1 = sampleWingSections(WING_STATIONS, sp.x1);
      const x0 = side * sp.x0;
      const x1 = side * sp.x1;
      const tag = side * (sp.outboard ? 2 : 1);

      const hY0 = wingSurfaceY(s0, uLead, true) + botOff;
      const hZ0 = wingChordZ(s0, uLead);
      const hY1 = wingSurfaceY(s1, uLead, true) + botOff;
      const hZ1 = wingChordZ(s1, uLead);
      const a0: AnimVec4 = [9, hY0, hZ0, tag];
      const a1: AnimVec4 = [9, hY1, hZ1, tag];

      const zT0 = wingChordZ(s0, uTrail);
      const zT1 = wingChordZ(s1, uTrail);
      const yT0 = wingSurfaceY(s0, uTrail, true);
      const yT1 = wingSurfaceY(s1, uTrail, true);

      // 8 corners: Top (L0, L1, T1, T0) and Bottom (L0, L1, T1, T0)
      const tL0: [number, number, number] = [x0, wingSurfaceY(s0, uLead, true) + topOff, hZ0];
      const tL1: [number, number, number] = [x1, wingSurfaceY(s1, uLead, true) + topOff, hZ1];
      const tT1: [number, number, number] = [x1, yT1 + topOff * 0.85, zT1];
      const tT0: [number, number, number] = [x0, yT0 + topOff * 0.85, zT0];

      const bL0: [number, number, number] = [x0, hY0, hZ0];
      const bL1: [number, number, number] = [x1, hY1, hZ1];
      const bT1: [number, number, number] = [x1, yT1 + botOff, zT1];
      const bT0: [number, number, number] = [x0, yT0 + botOff, zT0];

      if (side > 0) {
        // Top skin (clean silver-composite panel)
        pushQuad(tL0, tT0, tT1, tL1, a0, a1, SPOILER_TOP);
        // Underside facing aft when raised (dark graphite actuator cavity)
        pushQuad(bL0, bL1, bT1, bT0, a0, a1, SPOILER_DARK);
        // Trailing edge rim
        pushQuad(tT0, bT0, bT1, tT1, a0, a1, SPOILER_DARK);
        // Leading edge rim
        pushQuad(tL1, bL1, bL0, tL0, a1, a0, SPOILER_DARK);
        // Side rims
        pushQuad(tL0, bL0, bT0, tT0, a0, a0, SPOILER_DARK);
        pushQuad(tT1, bT1, bL1, tL1, a1, a1, SPOILER_DARK);
      } else {
        pushQuad(tL0, tL1, tT1, tT0, a0, a1, SPOILER_TOP);
        pushQuad(bL0, bT0, bT1, bL1, a0, a1, SPOILER_DARK);
        pushQuad(tT0, tT1, bT1, bT0, a0, a1, SPOILER_DARK);
        pushQuad(tL1, tL0, bL0, bL1, a1, a0, SPOILER_DARK);
        pushQuad(tL0, tT0, bT0, bL0, a0, a0, SPOILER_DARK);
        pushQuad(tT1, tL1, bL1, bT1, a1, a1, SPOILER_DARK);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));
  geo.setAttribute('aSurf', new THREE.Float32BufferAttribute(surf, 1));
  geo.setAttribute('aAnim', new THREE.Float32BufferAttribute(anim, 4));
  return geo;
}

/** Build swept, tapered, flexing outboard ailerons along outer wing trailing edge (both wings, 1 draw call). */
function buildAileronsGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1] as const) {
    parts.push(
      buildSweptTrailingWedge(
        WING_STATIONS,
        [21.45, 23.8, 27.25],
        side,
        0.80,
        1.035,
        0.008,
        -0.008,
        FLAP_SILVER,
        (s, sd) => [10, s.y, wingChordZ(s, 0.80), sd],
      ),
    );
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build swept tapered horizontal elevators + vertical rudder matching tailplane geometry (1 draw call). */
function buildTailControlsGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // Swept horizontal elevators (Mode 11)
  for (const side of [-1, 1] as const) {
    parts.push(
      buildSweptTrailingWedge(
        HSTAB_STATIONS,
        [1.15, 5.6, 9.75],
        side,
        0.74,
        1.04,
        0.008,
        -0.008,
        FLAP_SILVER,
        (s) => [11, s.y, wingChordZ(s, 0.74), 1],
      ),
    );
  }

  // Swept tapered vertical rudder (Mode 12) lofted along VFIN_STATIONS
  const ys = [1.8, 3.4, 7.8, 12.6, 13.65];
  const uLead = 0.73;
  const uTrail = 1.045;
  const rPos: number[] = [];
  const rNrm: number[] = [];
  const rCol: number[] = [];
  const rSurf: number[] = [];
  const rAnim: number[] = [];
  const pushRTri = (
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    a0: AnimVec4,
    a1: AnimVec4,
    a2: AnimVec4,
    cRgb: RGB,
  ) => {
    const fn = flatNormal(p0, p1, p2);
    rPos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
    rNrm.push(fn[0], fn[1], fn[2], fn[0], fn[1], fn[2], fn[0], fn[1], fn[2]);
    rCol.push(cRgb[0], cRgb[1], cRgb[2], cRgb[0], cRgb[1], cRgb[2], cRgb[0], cRgb[1], cRgb[2]);
    rSurf.push(MAT_PAINT, MAT_PAINT, MAT_PAINT);
    rAnim.push(a0[0], a0[1], a0[2], a0[3], a1[0], a1[1], a1[2], a1[3], a2[0], a2[1], a2[2], a2[3]);
  };
  const rRings = ys.map((y) => {
    const s = sampleFinSections(VFIN_STATIONS, y);
    const chord = s.zTrail - s.zLead;
    const z0 = s.zLead + uLead * chord;
    const z1 = s.zLead + uTrail * chord;
    const hw = s.halfThick * 0.62;
    return {
      a: [12, 0, z0, 1] as AnimVec4,
      pts: [
        [hw, y, z0] as [number, number, number],
        [0, y, z1] as [number, number, number],
        [-hw, y, z0] as [number, number, number],
      ],
    };
  });
  for (let i = 0; i < rRings.length - 1; i++) {
    const r0 = rRings[i];
    const r1 = rRings[i + 1];
    for (let k = 0; k < 3; k++) {
      const kn = (k + 1) % 3;
      const cRgb = k === 2 ? SPOILER_DARK : LIVERY_NAVY;
      pushRTri(r0.pts[k], r0.pts[kn], r1.pts[kn], r0.a, r0.a, r1.a, cRgb);
      pushRTri(r0.pts[k], r1.pts[kn], r1.pts[k], r0.a, r1.a, r1.a, cRgb);
    }
  }
  pushRTri(rRings[0].pts[0], rRings[0].pts[2], rRings[0].pts[1], rRings[0].a, rRings[0].a, rRings[0].a, SPOILER_DARK);
  const topR = rRings[rRings.length - 1];
  pushRTri(topR.pts[0], topR.pts[1], topR.pts[2], topR.a, topR.a, topR.a, LIVERY_NAVY);

  const rudGeo = new THREE.BufferGeometry();
  rudGeo.setAttribute('position', new THREE.Float32BufferAttribute(rPos, 3));
  rudGeo.setAttribute('normal', new THREE.Float32BufferAttribute(rNrm, 3));
  rudGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(rCol, 3));
  rudGeo.setAttribute('aSurf', new THREE.Float32BufferAttribute(rSurf, 1));
  rudGeo.setAttribute('aAnim', new THREE.Float32BufferAttribute(rAnim, 4));
  parts.push(rudGeo);

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build landing gear bay doors (2 nose doors + 2 main wing-root doors + 2 body doors) in 1 draw call. */
function buildGearBayDoorsGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1] as const) {
    // Nose gear bay doors flush with forward belly skin (y = -2.76), swinging outward & down
    const noseDoor = new THREE.BoxGeometry(0.54, 0.08, 2.35);
    noseDoor.translate(side * 0.28, -2.76, -21.15);
    parts.push(tagGeo(noseDoor, FUSE_BELLY, MAT_PAINT, [6, side * 0.56, -2.76, side]));

    // Main gear outer wing-root doors flush under inboard wing (y = -1.62)
    const mainOuter = new THREE.BoxGeometry(1.18, 0.09, 2.65);
    mainOuter.translate(side * 4.96, -1.62, 1.6);
    parts.push(tagGeo(mainOuter, WING_SILVER, MAT_PAINT, [6, side * 5.55, -1.62, side]));

    // Main gear inner belly-fairing wheel-well doors (mode 7: open during gear transit, close flush when locked down!)
    const mainInner = new THREE.BoxGeometry(1.36, 0.09, 2.45);
    mainInner.translate(side * 1.10, -3.42, 1.6);
    parts.push(tagGeo(mainInner, FUSE_BELLY, MAT_PAINT, [7, side * 1.78, -3.42, side]));
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Build tricycle nose gear strut with telescoping chrome oleo piston & spinning twin tires.
 * Pivot at belly gear-well hinge (0, -2.02, -21.2); unloaded tire bottom sits at local y = -2.32 (total -4.34 m),
 * matching ground height `deckY + AIRLINER_GEAR_HEIGHT + 0.14 - gearSquat * 0.22` with zero float or sink.
 */
function buildNoseGearGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const noseOleoTravel = 0.22;
  const animOleo: AnimVec4 = [2, noseOleoTravel, 0, 0];
  const animTire: AnimVec4 = [5, -1.90, 0, noseOleoTravel];

  // Upper painted outer barrel & drag brace (anchored rigidly to hinge)
  const upperStrut = new THREE.CylinderGeometry(0.18, 0.16, 1.32, 12);
  upperStrut.translate(0, -0.66, 0);
  parts.push(tagGeo(upperStrut, GEAR_STRUT, MAT_METAL, ANIM_RIGID));

  const brace = new THREE.CylinderGeometry(0.08, 0.08, 1.42, 8);
  brace.rotateX(0.46);
  brace.translate(0, -0.60, -0.36);
  parts.push(tagGeo(brace, GEAR_STRUT, MAT_METAL, ANIM_RIGID));

  // LED dual nose landing/taxi light bar on strut collar
  const lightBar = new THREE.BoxGeometry(0.36, 0.14, 0.14);
  lightBar.translate(0, -1.00, -0.20);
  parts.push(tagGeo(lightBar, ALLOY_HUB, MAT_METAL, ANIM_RIGID));

  // Telescoping chrome oleo inner piston + torque scissor link + lower axle fork
  const chromePiston = new THREE.CylinderGeometry(0.12, 0.12, 1.04, 12);
  chromePiston.translate(0, -1.42, 0);
  parts.push(tagGeo(chromePiston, CHROME_OLEO, MAT_METAL, animOleo));

  const torqueLink = new THREE.BoxGeometry(0.12, 0.36, 0.28);
  torqueLink.translate(0, -1.54, 0.18);
  parts.push(tagGeo(torqueLink, GEAR_STRUT, MAT_METAL, animOleo));

  const axle = new THREE.CylinderGeometry(0.09, 0.09, 0.98, 8);
  axle.rotateZ(Math.PI / 2);
  axle.translate(0, -1.90, 0);
  parts.push(tagGeo(axle, GEAR_STRUT, MAT_METAL, animOleo));

  // Spinning profiled twin nose tires (radius 0.42 m -> unloaded bottom at -1.90 - 0.42 = -2.32 m; total -4.34 m)
  for (const side of [-1, 1] as const) {
    parts.push(buildDetailedTire(0.42, 0.28, side * 0.38, -1.90, 0, animTire));
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Build main landing gear heavy oleo strut + telescoping chrome inner rod + tilting 4-wheel bogie truck + spinning tires.
 * Pivot at wing-root bay (±4.85, -1.72, 1.6); unloaded tire bottom sits at local y = -2.62 (total -4.34 m),
 * matching ground height `deckY + AIRLINER_GEAR_HEIGHT + 0.14 - gearSquat * 0.22` with zero float or sink.
 */
function buildMainGearGeometry(side: -1 | 1): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const mainOleoTravel = 0.22;
  const bogieTrunnionY = -2.08;
  const animOleo: AnimVec4 = [2, mainOleoTravel, 0, 0];
  const animBogie: AnimVec4 = [3, bogieTrunnionY, mainOleoTravel, 0];

  // Heavy upper outer cylinder + diagonal side-stay brace
  const upperStrut = new THREE.CylinderGeometry(0.24, 0.22, 1.40, 12);
  upperStrut.translate(0, -0.70, 0);
  parts.push(tagGeo(upperStrut, GEAR_STRUT, MAT_METAL, ANIM_RIGID));

  const brace = new THREE.CylinderGeometry(0.11, 0.11, 2.08, 8);
  brace.rotateZ(side * -0.56);
  brace.translate(side * -0.64, -0.80, 0);
  parts.push(tagGeo(brace, GEAR_STRUT, MAT_METAL, ANIM_RIGID));

  // Telescoping chrome oleo inner piston & torque scissor links
  const chromePiston = new THREE.CylinderGeometry(0.16, 0.16, 1.18, 12);
  chromePiston.translate(0, -1.54, 0);
  parts.push(tagGeo(chromePiston, CHROME_OLEO, MAT_METAL, animOleo));

  const scissor = new THREE.BoxGeometry(0.16, 0.42, 0.34);
  scissor.translate(0, -1.68, 0.24);
  parts.push(tagGeo(scissor, GEAR_STRUT, MAT_METAL, animOleo));

  // Tilting 4-wheel bogie truck beam (+11° nose-up in flight -> 0° flat on touchdown!)
  const beam = new THREE.BoxGeometry(0.30, 0.24, 2.04);
  beam.translate(0, bogieTrunnionY, 0);
  parts.push(tagGeo(beam, GEAR_STRUT, MAT_METAL, animBogie));

  for (const axZ of [-0.74, 0.74]) {
    const axle = new THREE.CylinderGeometry(0.11, 0.11, 1.42, 8);
    axle.rotateZ(Math.PI / 2);
    axle.translate(0, bogieTrunnionY, axZ);
    parts.push(tagGeo(axle, GEAR_STRUT, MAT_METAL, animBogie));

    const animTire: AnimVec4 = [4, bogieTrunnionY, axZ, mainOleoTravel];
    for (const wSide of [-1, 1] as const) {
      // Main tire radius 0.54 m -> unloaded bottom at -2.08 - 0.54 = -2.62 m (-1.72 - 2.62 = -4.34 m)
      parts.push(buildDetailedTire(0.54, 0.36, wSide * 0.58, bogieTrunnionY, axZ, animTire));
    }
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Ultra-lightweight 3D Boeing 787 flight deck glareshield & subtle corner windshield pillars (~140 tris).
 * Positioned around local z = -1.78..-2.28 relative to cockpit eye (0, 2.35, -24.2) so it sits cleanly
 * beyond near=1.4 m and frames the horizon realistically without obstructing the runway or PAPI.
 */
function buildCockpitFrameGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // Sculpted 3-segment curved glareshield coaming deck + solid enclosed lower instrument panel bulkhead
  // (extends cleanly past bottom & side viewport edges so no exterior geometry/buildings ever peek beneath)
  const centerDash = new THREE.BoxGeometry(1.96, 0.11, 0.50);
  centerDash.rotateX(0.07);
  centerDash.translate(0, -0.70, -1.96);
  parts.push(tagGeo(centerDash, COCKPIT_TRIM, MAT_COCKPIT, ANIM_RIGID));

  // Solid matte charcoal lower instrument bulkhead tucked flush under glareshield lip (top -0.66 .. bottom -1.94)
  const lowerBulkhead = new THREE.BoxGeometry(4.40, 1.28, 0.14);
  lowerBulkhead.translate(0, -1.30, -1.78);
  parts.push(tagGeo(lowerBulkhead, [0.048, 0.058, 0.074], MAT_COCKPIT, ANIM_RIGID));

  // Sleek recessed Mode Control Panel (MCP) fascia lip beneath glareshield overhang
  const mcpBar = new THREE.BoxGeometry(1.60, 0.075, 0.10);
  mcpBar.translate(0, -0.78, -1.74);
  parts.push(tagGeo(mcpBar, [0.075, 0.09, 0.112], MAT_COCKPIT, ANIM_RIGID));

  for (const side of [-1, 1] as const) {
    // Winged side coaming shoulders
    const sideDash = new THREE.BoxGeometry(1.24, 0.11, 0.46);
    sideDash.rotateY(side * -0.24);
    sideDash.rotateX(0.07);
    sideDash.translate(side * 1.38, -0.72, -1.86);
    parts.push(tagGeo(sideDash, COCKPIT_TRIM, MAT_COCKPIT, ANIM_RIGID));

    // Recessed wide 787 flight-deck display bezel hints on lower panel
    const mfdBezel = new THREE.BoxGeometry(0.68, 0.36, 0.03);
    mfdBezel.translate(side * 0.56, -1.04, -1.70);
    parts.push(tagGeo(mfdBezel, [0.022, 0.036, 0.050], MAT_COCKPIT, ANIM_RIGID));

    // Subtle slim angled outer A-pillars at peripheral left/right corners (keeps runway 100% clear)
    const pillar = new THREE.BoxGeometry(0.085, 1.66, 0.11);
    pillar.rotateZ(side * 0.14);
    pillar.rotateY(side * -0.22);
    pillar.translate(side * 1.56, 0.05, -1.86);
    parts.push(tagGeo(pillar, COCKPIT_TRIM, MAT_COCKPIT, ANIM_RIGID));

    // Upper side windshield brow arch (high above horizon, cleanly clear on portrait mobile too)
    const sideBrow = new THREE.BoxGeometry(0.92, 0.10, 0.24);
    sideBrow.rotateY(side * -0.22);
    sideBrow.rotateZ(side * -0.08);
    sideBrow.translate(side * 1.12, 0.88, -1.88);
    parts.push(tagGeo(sideBrow, COCKPIT_TRIM, MAT_COCKPIT, ANIM_RIGID));
  }

  // Clean upper center windshield brow (stays above top sightline on both desktop & portrait mobile)
  const centerBrow = new THREE.BoxGeometry(1.48, 0.10, 0.26);
  centerBrow.translate(0, 0.92, -1.92);
  parts.push(tagGeo(centerBrow, COCKPIT_TRIM, MAT_COCKPIT, ANIM_RIGID));

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

interface AirlinerShaderUniforms {
  uWingFlex: { value: number };
  uFlapDeploy: { value: number };
  uSpoilers: { value: THREE.Vector4 };
  uAileron: { value: number };
  uElevator: { value: number };
  uRudder: { value: number };
  uGearSquat: { value: number };
  uBogieTilt: { value: number };
  uTireSpin: { value: number };
  uNoseTireSpin: { value: number };
  uGearDoor: { value: number };
  uInnerGearDoor: { value: number };
  uLandingGlow: { value: number };
}

function createAirlinerMaterials(env: Env): {
  mat: THREE.ShaderMaterial;
  depthMat: THREE.ShaderMaterial;
  uniforms: AirlinerShaderUniforms;
} {
  const uniforms: AirlinerShaderUniforms = {
    uWingFlex: { value: 1.0 },
    uFlapDeploy: { value: 0.0 },
    uSpoilers: { value: new THREE.Vector4(0, 0, 0, 0) },
    uAileron: { value: 0.0 },
    uElevator: { value: 0.0 },
    uRudder: { value: 0.0 },
    uGearSquat: { value: 0.0 },
    uBogieTilt: { value: 0.0 },
    uTireSpin: { value: 0.0 },
    uNoseTireSpin: { value: 0.0 },
    uGearDoor: { value: 0.0 },
    uInnerGearDoor: { value: 0.0 },
    uLandingGlow: { value: 0.0 },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env, ...uniforms },
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      uniform float uWingFlex;
      uniform float uFlapDeploy;
      uniform vec4 uSpoilers;
      uniform float uAileron;
      uniform float uElevator;
      uniform float uRudder;
      uniform float uGearSquat;
      uniform float uBogieTilt;
      uniform float uTireSpin;
      uniform float uNoseTireSpin;
      uniform float uGearDoor;
      uniform float uInnerGearDoor;

      attribute vec3 aColor;
      attribute float aSurf;
      attribute vec4 aAnim;

      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vSurf;
      varying vec3 vLocal;
      varying float vAnimMode;

      float wingFlexDisp(float absX, float flex) {
        float span = clamp((absX - 3.0) / 27.1, 0.0, 1.0);
        return (flex - 1.0) * 1.85 * span * span * (0.65 + 0.35 * span);
      }
      float wingFlexSlope(float absX, float flex) {
        float span = clamp((absX - 3.0) / 27.1, 0.0, 1.0);
        return (flex - 1.0) * (1.85 / 27.1) * (1.30 * span + 1.05 * span * span);
      }

      void main() {
        vec3 pos = position;
        vec3 nrm = normal;
        float mode = floor(aAnim.x + 0.5);
        vLocal = position;
        vAnimMode = mode;

        if (mode < 0.5) {
          // Aeroelastic 787 wing lift flex (excludes horizontal tailplane at z >= 14.5)
          if (abs(pos.x) > 3.0 && pos.z < 14.5) {
            float absX = abs(pos.x);
            pos.y += wingFlexDisp(absX, uWingFlex);
            float sl = wingFlexSlope(absX, uWingFlex) * sign(pos.x);
            nrm = normalize(vec3(nrm.x - sl * nrm.y, nrm.y + sl * nrm.x, nrm.z));
          }
        } else if (mode > 1.5 && mode < 2.5) {
          // Mode 2: Telescoping chrome oleo inner strut
          pos.y += uGearSquat * aAnim.y;
        } else if (mode > 2.5 && mode < 3.5) {
          // Mode 3: Main-gear 4-wheel bogie hang tilt (+11 deg in flight -> 0 deg flat on touchdown) + oleo squat
          float ty = aAnim.y;
          float c = cos(uBogieTilt);
          float s = sin(uBogieTilt);
          float dy = pos.y - ty;
          float dz = pos.z;
          pos.y = ty + dy * c - dz * s + uGearSquat * aAnim.z;
          pos.z = dy * s + dz * c;
          nrm = normalize(vec3(nrm.x, nrm.y * c - nrm.z * s, nrm.y * s + nrm.z * c));
        } else if (mode > 3.5 && mode < 4.5) {
          // Mode 4: Main-gear spinning tires -> bogie tilt -> oleo squat
          float ay = aAnim.y;
          float az = aAnim.z;
          float cs = cos(uTireSpin);
          float ss = sin(uTireSpin);
          float dy = pos.y - ay;
          float dz = pos.z - az;
          pos.y = ay + dy * cs + dz * ss;
          pos.z = az - dy * ss + dz * cs;
          nrm = vec3(nrm.x, nrm.y * cs + nrm.z * ss, -nrm.y * ss + nrm.z * cs);

          float cb = cos(uBogieTilt);
          float sb = sin(uBogieTilt);
          float by = pos.y - ay;
          float bz = pos.z;
          pos.y = ay + by * cb - bz * sb + uGearSquat * aAnim.w;
          pos.z = by * sb + bz * cb;
          nrm = normalize(vec3(nrm.x, nrm.y * cb - nrm.z * sb, nrm.y * sb + nrm.z * cb));
        } else if (mode > 4.5 && mode < 5.5) {
          // Mode 5: Nose-gear spinning twin tires + oleo squat
          float ay = aAnim.y;
          float az = aAnim.z;
          float cs = cos(uNoseTireSpin);
          float ss = sin(uNoseTireSpin);
          float dy = pos.y - ay;
          float dz = pos.z - az;
          pos.y = ay + dy * cs + dz * ss + uGearSquat * aAnim.w;
          pos.z = az - dy * ss + dz * cs;
          nrm = normalize(vec3(nrm.x, nrm.y * cs + nrm.z * ss, -nrm.y * ss + nrm.z * cs));
        } else if (mode > 5.5 && mode < 7.5) {
          // Mode 6: Outer/nose gear doors stay open when gear down; Mode 7: Inner main doors open in transit, close flush when locked down
          float hx = aAnim.y;
          float hy = aAnim.z;
          float doorOpen = mode > 6.5 ? uInnerGearDoor : uGearDoor;
          float ang = aAnim.w * doorOpen * 1.48;
          float cd = cos(ang);
          float sd = sin(ang);
          float dx = pos.x - hx;
          float dy = pos.y - hy;
          pos.x = hx + dx * cd - dy * sd;
          pos.y = hy + dx * sd + dy * cd;
          nrm = normalize(vec3(nrm.x * cd - nrm.y * sd, nrm.x * sd + nrm.y * cd, nrm.z));
        } else if (mode > 7.5 && mode < 8.5) {
          // Mode 8: Swept tapered Fowler flaps + flaperon sliding aft/down along flap tracks & flexing with wing
          float hy = aAnim.y;
          float hz = aAnim.z;
          float slide = aAnim.w;
          float ext = smoothstep(0.0, 0.75, uFlapDeploy) * 0.72 + smoothstep(0.35, 1.0, uFlapDeploy) * 0.28;
          float ang = uFlapDeploy * (0.28 + 0.30 * uFlapDeploy) * clamp(slide / 0.85, 0.45, 1.12);
          float dy = pos.y - hy;
          float dz = pos.z - hz;
          float cf = cos(ang);
          float sf = sin(ang);
          pos.y = hy + dy * cf - dz * sf - ext * slide * 0.22;
          pos.z = hz + dy * sf + dz * cf + ext * slide;
          nrm = vec3(nrm.x, nrm.y * cf - nrm.z * sf, nrm.y * sf + nrm.z * cf);
          float absX = abs(pos.x);
          if (absX > 3.0) {
            pos.y += wingFlexDisp(absX, uWingFlex);
            float sl = wingFlexSlope(absX, uWingFlex) * sign(pos.x);
            nrm = normalize(vec3(nrm.x - sl * nrm.y, nrm.y + sl * nrm.x, nrm.z));
          }
        } else if (mode > 8.5 && mode < 9.5) {
          // Mode 9: 6 segmented tapered swept spoiler panels per wing hinging upward on upper wing skin & flexing with wing
          float hy = aAnim.y;
          float hz = aAnim.z;
          float tag = aAnim.w;
          float spAmt = tag < -1.5 ? uSpoilers.y : tag < 0.0 ? uSpoilers.x : tag > 1.5 ? uSpoilers.w : uSpoilers.z;
          float ang = spAmt * 0.90;
          float dy = pos.y - hy;
          float dz = pos.z - hz;
          float cs = cos(ang);
          float ss = sin(ang);
          pos.y = hy + dy * cs + dz * ss;
          pos.z = hz - dy * ss + dz * cs;
          nrm = vec3(nrm.x, nrm.y * cs + nrm.z * ss, -nrm.y * ss + nrm.z * cs);
          float absX = abs(pos.x);
          if (absX > 3.0) {
            pos.y += wingFlexDisp(absX, uWingFlex);
            float sl = wingFlexSlope(absX, uWingFlex) * sign(pos.x);
            nrm = normalize(vec3(nrm.x - sl * nrm.y, nrm.y + sl * nrm.x, nrm.z));
          }
        } else if (mode > 9.5 && mode < 10.5) {
          // Mode 10: Swept tapered outboard ailerons hinging smoothly along outer trailing edge & flexing with wing
          float hy = aAnim.y;
          float hz = aAnim.z;
          float ang = -aAnim.w * uAileron * 0.36;
          float dy = pos.y - hy;
          float dz = pos.z - hz;
          float ca = cos(ang);
          float sa = sin(ang);
          pos.y = hy + dy * ca - dz * sa;
          pos.z = hz + dy * sa + dz * ca;
          nrm = vec3(nrm.x, nrm.y * ca - nrm.z * sa, nrm.y * sa + nrm.z * ca);
          float absX = abs(pos.x);
          if (absX > 3.0) {
            pos.y += wingFlexDisp(absX, uWingFlex);
            float sl = wingFlexSlope(absX, uWingFlex) * sign(pos.x);
            nrm = normalize(vec3(nrm.x - sl * nrm.y, nrm.y + sl * nrm.x, nrm.z));
          }
        } else if (mode > 10.5 && mode < 11.5) {
          // Mode 11: Swept tapered horizontal stabilizer elevators
          float hy = aAnim.y;
          float hz = aAnim.z;
          float ang = -uElevator * 0.34;
          float dy = pos.y - hy;
          float dz = pos.z - hz;
          float ce = cos(ang);
          float se = sin(ang);
          pos.y = hy + dy * ce - dz * se;
          pos.z = hz + dy * se + dz * ce;
          nrm = normalize(vec3(nrm.x, nrm.y * ce - nrm.z * se, nrm.y * se + nrm.z * ce));
        } else if (mode > 11.5) {
          // Mode 12: Swept tapered vertical stabilizer rudder
          float hz = aAnim.z;
          float ang = uRudder * 0.38;
          float dx = pos.x;
          float dz = pos.z - hz;
          float cr = cos(ang);
          float sr = sin(ang);
          pos.x = dx * cr + dz * sr;
          pos.z = hz - dx * sr + dz * cr;
          nrm = normalize(vec3(nrm.x * cr + nrm.z * sr, nrm.y, -nrm.x * sr + nrm.z * cr));
        }

        vec4 wp = modelMatrix * vec4(pos, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * nrm);
        vColor = aColor;
        vSurf = aSurf;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      uniform float uLandingGlow;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vSurf;
      varying vec3 vLocal;
      varying float vAnimMode;

      void main() {
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 col = vColor;
        float sf = floor(vSurf + 0.5);
        vec3 emit = vec3(0.0);

        vec3 viewDir = normalize(cameraPosition - vWorld);
        vec3 halfV = normalize(uSunDir + viewDir);
        float ndh = max(dot(n, halfV), 0.0);
        float ndv = clamp(dot(n, viewDir), 0.0, 1.0);
        float fres = pow(max(1.0 - ndv, 1e-4), 3.8);
        vec3 refl = reflect(-viewDir, n);
        vec3 skyRefl = skyColor(normalize(vec3(refl.x, max(refl.y, 0.04), refl.z)));

        if (sf == 2.0) {
          // Iconic 4-pane Boeing 787 wrap-around cockpit windshield with crisp slope-tracked composite mullions
          float az = atan(vLocal.x, max(0.25, -(vLocal.z + 21.6)));
          float tNose = clamp((vLocal.z + 25.45) / 3.35, 0.0, 1.0);
          float ycNose = mix(-0.32, -0.06, tNose);
          float rNose = mix(1.92, 2.66, tNose) * 1.06;
          float sinCockpit = (vLocal.y - ycNose) / max(rNose, 0.5);
          float centerMullion = 1.0 - smoothstep(0.024, 0.044, abs(az));
          float sideMullion = 1.0 - smoothstep(0.022, 0.042, abs(abs(az) - 0.58));
          float rearFrame = smoothstep(1.22, 1.30, abs(az));
          float topFrame = smoothstep(0.57, 0.63, sinCockpit);
          float botFrame = 1.0 - smoothstep(0.17, 0.23, sinCockpit);
          float frameMask = clamp(max(max(centerMullion, sideMullion), max(rearFrame, max(topFrame, botFrame))), 0.0, 1.0);

          vec3 glassCol = mix(col, vec3(0.04, 0.08, 0.11), 0.35);
          vec3 frameCol = vec3(0.38, 0.41, 0.45);
          vec3 litGlass = shade(glassCol, n, vWorld, 1.0)
            + skyRefl * (0.16 + 0.52 * fres)
            + uSunLight * (pow(ndh, 130.0) * 0.92 + pow(ndh, 28.0) * 0.14);
          vec3 litFrame = shade(frameCol, n, vWorld, 1.0)
            + uSunLight * pow(ndh, 64.0) * 0.16 + skyRefl * (0.04 + 0.10 * fres);
          vec3 lit = mix(litGlass, litFrame, frameMask);
          // Subtle warm instrument-panel cockpit glow visible through panes at dusk/night
          emit = vec3(0.95, 0.72, 0.44) * (1.0 - frameMask) * uCity * 0.12;
          gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
          return;
        }

        if (sf == 3.0) {
          // Oversized Boeing 787 electrochromic oval cabin windows with recessed depth & warm varied night glow
          float cellZ = fract(vLocal.z * 0.88);
          float winIdx = floor(vLocal.z * 0.88);
          float winX = (cellZ - 0.5) * 2.0;
          float winY = clamp((vLocal.y - 0.63) / 0.34, -1.5, 1.5);
          float oval = length(vec2(winX * 1.18, winY * 0.85));
          float winMask = 1.0 - smoothstep(0.58, 0.72, oval);
          float rimMask = smoothstep(0.55, 0.68, oval) * (1.0 - smoothstep(0.70, 0.82, oval));
          float randShade = hash12(vec2(winIdx, sign(vLocal.x) * 3.7 + 1.1));
          float litChance = smoothstep(0.18, 0.85, randShade);

          vec3 skinCol = vec3(0.47, 0.50, 0.54);
          vec3 glassCol = mix(col, vec3(0.025, 0.042, 0.075), 0.45);
          col = mix(skinCol, glassCol, winMask);
          col = mix(col, vec3(0.28, 0.31, 0.36), rimMask * 0.55);

          vec3 lit = shade(col, n, vWorld, 1.0);
          lit += skyRefl * (0.06 + 0.24 * fres) * winMask + uSunLight * pow(ndh, 96.0) * (0.14 + 0.48 * winMask);
          lit = min(lit, vec3(0.98));
          // Warm amber cabin glow with occasional electrochromic dimmed blue-teal shades
          vec3 cabinTone = mix(vec3(0.42, 0.66, 0.95) * 0.22, vec3(1.0, 0.84, 0.58), litChance);
          emit = cabinTone * winMask * (0.18 + 0.82 * uCity) * 0.46;
          gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
          return;
        }

        if (sf == 0.0) {
          // Dreamliner composite clearcoat: fine panel seams + wing-root & under-wing nacelle AO
          float seamZ = smoothstep(0.0, 0.045, fract(vLocal.z * 0.22));
          float seamX = smoothstep(0.0, 0.045, fract(abs(vLocal.x) * 0.28));
          float ribLine = abs(vLocal.x) > 3.2 && vLocal.z < 14.0
            ? smoothstep(0.0, 0.035, fract(abs(vLocal.x) * 0.55))
            : 1.0;
          // Wing-root fillet AO & under-wing pylon/nacelle ambient occlusion (strict edge0 < edge1 smoothstep)
          float rootProx = (1.0 - smoothstep(2.5, 5.8, abs(vLocal.x)))
            * smoothstep(-9.0, -5.5, vLocal.z) * (1.0 - smoothstep(4.2, 7.2, vLocal.z))
            * (1.0 - smoothstep(-1.6, 1.2, vLocal.y));
          float nacProx = (1.0 - smoothstep(1.1, 3.2, abs(abs(vLocal.x) - 9.8)))
            * smoothstep(-7.5, -4.2, vLocal.z) * (1.0 - smoothstep(-0.2, 2.6, vLocal.z))
            * (1.0 - smoothstep(-1.8, -0.2, vLocal.y));
          float hemiAO = 0.86 + 0.14 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
          float jointAO = (1.0 - 0.18 * rootProx) * (1.0 - 0.16 * nacProx);
          col *= mix(0.955, 1.0, seamZ * seamX * ribLine) * hemiAO * jointAO;

          vec3 lit = shade(col, n, vWorld, 1.0);
          // Dual-lobe composite clearcoat (broad satin + tight glossy specular) + Fresnel sky reflection
          float specBroad = pow(ndh, 22.0) * 0.075;
          float specCoat = pow(ndh, 112.0) * 0.22;
          lit += uSunLight * (specBroad + specCoat) + skyRefl * (0.03 + 0.15 * fres);
          lit = min(lit, vec3(0.98));

          // Night tailfin logo floodlight cone (warms the navy/cyan stabilizer smoothly at night)
          if (vLocal.y > 1.8 && vLocal.z > 16.0) {
            float finSpot = smoothstep(1.8, 5.2, vLocal.y) * (1.0 - smoothstep(12.2, 14.3, vLocal.y));
            emit += col * (0.28 + 0.42 * finSpot) * uCity;
          }
          // Nose & wing-root landing light spill glow onto forward fuselage belly & inboard wing leading edge
          if (uLandingGlow > 0.01 && uCity > 0.04) {
            float noseSpill = 1.0 - smoothstep(0.6, 4.5, length(vLocal - vec3(0.0, -2.0, -22.2)));
            float wingRootSpill = 1.0 - smoothstep(0.5, 4.2, length(vec3(abs(vLocal.x) - 4.2, vLocal.y + 1.15, vLocal.z + 6.8)));
            emit += vec3(1.0, 0.95, 0.82) * (noseSpill * 0.34 + wingRootSpill * 0.42) * uLandingGlow * uCity;
          }
          gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
          return;
        }

        if (sf == 1.0) {
          // Brushed aerospace titanium (GEnx intake lip) & mirror chrome oleo struts
          float isChrome = vAnimMode > 1.5 && vAnimMode < 2.5 ? 1.0 : 0.0;
          vec3 lit = shade(col, n, vWorld, 1.0);
          vec3 metalTint = mix(col * 1.45 + 0.12, vec3(0.88, 0.92, 0.98), isChrome);
          float specWide = pow(ndh, 36.0) * mix(0.28, 0.44, isChrome);
          float specSharp = pow(ndh, 160.0) * mix(0.56, 0.85, isChrome);
          lit += uSunLight * (specWide + specSharp) + skyRefl * metalTint * (0.14 + 0.56 * fres);
          lit = min(lit, vec3(1.08));
          gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
          return;
        }

        if (sf == 4.0) {
          // Matte grooved aircraft tire rubber with subtle tread ridges & sidewall grazing sheen
          float treadGroove = 0.88 + 0.12 * sin(vLocal.x * 78.0);
          col *= treadGroove;
          vec3 lit = shade(col, n, vWorld, 1.0);
          lit += uSunLight * pow(ndh, 16.0) * 0.045 + skyLight(n) * fres * 0.05;
          gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
          return;
        }

        // MAT_COCKPIT (5): sleek anti-glare matte charcoal 787 flight deck with subtle fine MCP hairline backlight
        vec3 lit = shade(col, n, vWorld, 1.0);
        lit += skyLight(n) * fres * 0.035 + uSunLight * pow(ndh, 28.0) * 0.035;
        if (vLocal.y > -0.80 && vLocal.y < -0.76 && abs(vLocal.x) < 0.72 && vLocal.z > -1.76) {
          float hair = (1.0 - smoothstep(0.005, 0.016, abs(vLocal.y + 0.78)));
          float seg = smoothstep(0.06, 0.12, fract(vLocal.x * 5.0)) * (1.0 - smoothstep(0.84, 0.90, fract(vLocal.x * 5.0)));
          vec3 glowCol = mix(vec3(0.24, 0.82, 0.76), vec3(0.92, 0.74, 0.42), step(0.22, abs(vLocal.x)));
          emit += glowCol * hair * seg * (0.04 + 0.22 * uCity);
        }
        gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'airliner-pbr-v2';

  // Matching shadow depth shader with exact uWingFlex + control surface deformation (casts crisp flexing shadow!)
  const depthMat = new THREE.ShaderMaterial({
    uniforms: {
      uWingFlex: uniforms.uWingFlex,
      uFlapDeploy: uniforms.uFlapDeploy,
      uSpoilers: uniforms.uSpoilers,
      uAileron: uniforms.uAileron,
    },
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      uniform float uWingFlex;
      uniform float uFlapDeploy;
      uniform vec4 uSpoilers;
      uniform float uAileron;
      attribute vec4 aAnim;
      float wingFlexDisp(float absX, float flex) {
        float span = clamp((absX - 3.0) / 27.1, 0.0, 1.0);
        return (flex - 1.0) * 1.85 * span * span * (0.65 + 0.35 * span);
      }
      void main() {
        vec3 pos = position;
        float mode = floor(aAnim.x + 0.5);
        if (mode < 0.5 && abs(pos.x) > 3.0 && pos.z < 14.5) {
          pos.y += wingFlexDisp(abs(pos.x), uWingFlex);
        } else if (mode > 7.5 && mode < 8.5) {
          float hy = aAnim.y;
          float hz = aAnim.z;
          float slide = aAnim.w;
          float ext = smoothstep(0.0, 0.75, uFlapDeploy) * 0.72 + smoothstep(0.35, 1.0, uFlapDeploy) * 0.28;
          float ang = uFlapDeploy * (0.28 + 0.30 * uFlapDeploy) * clamp(slide / 0.85, 0.45, 1.12);
          float dy = pos.y - hy;
          float dz = pos.z - hz;
          pos.y = hy + dy * cos(ang) - dz * sin(ang) - ext * slide * 0.22;
          pos.z = hz + dy * sin(ang) + dz * cos(ang) + ext * slide;
          if (abs(pos.x) > 3.0) pos.y += wingFlexDisp(abs(pos.x), uWingFlex);
        } else if (mode > 8.5 && mode < 9.5) {
          float hy = aAnim.y;
          float hz = aAnim.z;
          float tag = aAnim.w;
          float spAmt = tag < -1.5 ? uSpoilers.y : tag < 0.0 ? uSpoilers.x : tag > 1.5 ? uSpoilers.w : uSpoilers.z;
          float ang = spAmt * 0.90;
          float dy = pos.y - hy;
          float dz = pos.z - hz;
          pos.y = hy + dy * cos(ang) + dz * sin(ang);
          pos.z = hz - dy * sin(ang) + dz * cos(ang);
          if (abs(pos.x) > 3.0) pos.y += wingFlexDisp(abs(pos.x), uWingFlex);
        } else if (mode > 9.5 && mode < 10.5) {
          float hy = aAnim.y;
          float hz = aAnim.z;
          float ang = -aAnim.w * uAileron * 0.36;
          float dy = pos.y - hy;
          float dz = pos.z - hz;
          pos.y = hy + dy * cos(ang) - dz * sin(ang);
          pos.z = hz + dy * sin(ang) + dz * cos(ang);
          if (abs(pos.x) > 3.0) pos.y += wingFlexDisp(abs(pos.x), uWingFlex);
        }
        gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      void main() {
        gl_FragColor = vec4(1.0);
      }
    `,
  });
  depthMat.customProgramCacheKey = () => 'airliner-depth-v1';

  return { mat, depthMat, uniforms };
}

const SMOKE_COUNT = 40;

export interface PlayerAirlinerRig {
  group: THREE.Group;
  setVisible(visible: boolean): void;
  update(
    state: AirlinerFlightState,
    dtSec: number,
    reducedMotion: boolean,
    scaleX?: number,
    scaleZ?: number,
    camRollDeg?: number,
  ): void;
  dispose(): void;
}

/**
 * Build the lazy-loaded player Boeing 787-8 Dreamliner rig (~10k smooth-normal tris, <= 21 draw calls):
 * aeroelastic flexing supercritical wings + matching depth-shadow shader, animated Fowler flaps,
 * roll-mixed spoilers, ailerons, elevators, rudder, spinning 18-blade GEnx turbofans, translating
 * serrated-chevron thrust reversers revealing dark cascade vanes, bay-door + telescoping chrome oleo +
 * tilting 4-wheel bogie + spinning-tire landing gear, cockpit glareshield, exterior aviation lights,
 * and multi-stage touchdown tire smoke / nose puff / reverse-thrust spray.
 */
export function buildPlayerAirlinerRig(env: Env): PlayerAirlinerRig {
  const root = new THREE.Group();
  root.name = 'player-airliner-rig';
  root.visible = false;

  const geometries: THREE.BufferGeometry[] = [];
  const { mat, depthMat, uniforms } = createAirlinerMaterials(env);

  const planeRoot = new THREE.Group();
  planeRoot.name = 'player-airliner';
  planeRoot.rotation.order = 'YXZ';
  root.add(planeRoot);

  // 1. Main fuselage + flexing wings + tail + GEnx nacelles + cascade vanes + chevron core nozzles (1 draw call + flexing shadow)
  const airframeGeo = buildStaticAirframe();
  geometries.push(airframeGeo);
  const airframeMesh = new THREE.Mesh(airframeGeo, mat);
  airframeMesh.name = 'airliner-airframe';
  airframeMesh.frustumCulled = false;
  airframeMesh.userData.depthMaterial = depthMat;
  airframeMesh.layers.enable(SHADOW_LAYER);
  planeRoot.add(airframeMesh);

  // 2. Spinning 18-blade turbofan rotors & sliding chevron thrust-reverser sleeves (4 draw calls)
  const fanGeo = buildTurbofanRotor();
  const revGeo = buildReverserSleeve();
  geometries.push(fanGeo, revGeo);
  const fans: { mesh: THREE.Mesh; side: -1 | 1; baseX: number; baseY: number; baseZ: number }[] = [];
  const reversers: { mesh: THREE.Mesh; side: -1 | 1; baseX: number; baseY: number; baseZ: number }[] = [];
  for (const side of [-1, 1] as const) {
    const tag = side < 0 ? 'l' : 'r';
    const ex = side * 9.8, ey = -2.10, ez = -4.6;
    const fan = new THREE.Mesh(fanGeo, mat);
    fan.name = `airliner-fan-${tag}`;
    fan.position.set(ex, ey, ez - 1.48);
    fan.frustumCulled = false;
    planeRoot.add(fan);
    fans.push({ mesh: fan, side, baseX: ex, baseY: ey, baseZ: ez - 1.48 });

    const rev = new THREE.Mesh(revGeo, mat);
    rev.name = `airliner-reverser-${tag}`;
    rev.position.set(ex, ey, ez + 1.15);
    rev.frustumCulled = false;
    planeRoot.add(rev);
    reversers.push({ mesh: rev, side, baseX: ex, baseY: ey, baseZ: ez + 1.15 });
  }

  // 3. Swept tapered flexing Fowler flaps, 6-panel segmented spoilers, ailerons & tail controls (4 draw calls, shadow-synced)
  const flapsGeo = buildFlapsGeometry();
  const spoilersGeo = buildSpoilersGeometry();
  const aileronsGeo = buildAileronsGeometry();
  const tailCtrlGeo = buildTailControlsGeometry();
  geometries.push(flapsGeo, spoilersGeo, aileronsGeo, tailCtrlGeo);

  const flapsMesh = new THREE.Mesh(flapsGeo, mat);
  flapsMesh.name = 'airliner-flaps';
  flapsMesh.frustumCulled = false;
  flapsMesh.userData.depthMaterial = depthMat;
  flapsMesh.layers.enable(SHADOW_LAYER);
  planeRoot.add(flapsMesh);

  const spoilersMesh = new THREE.Mesh(spoilersGeo, mat);
  spoilersMesh.name = 'airliner-spoilers';
  spoilersMesh.frustumCulled = false;
  spoilersMesh.userData.depthMaterial = depthMat;
  spoilersMesh.layers.enable(SHADOW_LAYER);
  planeRoot.add(spoilersMesh);

  const aileronsMesh = new THREE.Mesh(aileronsGeo, mat);
  aileronsMesh.name = 'airliner-ailerons';
  aileronsMesh.frustumCulled = false;
  aileronsMesh.userData.depthMaterial = depthMat;
  aileronsMesh.layers.enable(SHADOW_LAYER);
  planeRoot.add(aileronsMesh);

  const tailCtrlMesh = new THREE.Mesh(tailCtrlGeo, mat);
  tailCtrlMesh.name = 'airliner-tail-controls';
  tailCtrlMesh.frustumCulled = false;
  planeRoot.add(tailCtrlMesh);

  // 5. Retractable tricycle landing gear + bay doors + telescoping chrome oleos + tilting bogies + spinning tires (4 draw calls)
  const gearDoorsGeo = buildGearBayDoorsGeometry();
  geometries.push(gearDoorsGeo);
  const gearDoorsMesh = new THREE.Mesh(gearDoorsGeo, mat);
  gearDoorsMesh.name = 'airliner-gear-doors';
  gearDoorsMesh.frustumCulled = false;
  planeRoot.add(gearDoorsMesh);

  const noseGearPivot = new THREE.Group();
  noseGearPivot.position.set(0, -2.02, -21.2);
  const noseGearGeo = buildNoseGearGeometry();
  geometries.push(noseGearGeo);
  const noseGearMesh = new THREE.Mesh(noseGearGeo, mat);
  noseGearMesh.name = 'airliner-nose-gear';
  noseGearMesh.frustumCulled = false;
  noseGearPivot.add(noseGearMesh);
  planeRoot.add(noseGearPivot);

  const mainGearPivots: { obj: THREE.Group; side: -1 | 1 }[] = [];
  for (const side of [-1, 1] as const) {
    const mp = new THREE.Group();
    mp.position.set(side * 4.85, -1.72, 1.6);
    const mgGeo = buildMainGearGeometry(side);
    geometries.push(mgGeo);
    const mgMesh = new THREE.Mesh(mgGeo, mat);
    mgMesh.name = side < 0 ? 'airliner-main-gear-l' : 'airliner-main-gear-r';
    mgMesh.frustumCulled = false;
    mp.add(mgMesh);
    planeRoot.add(mp);
    mainGearPivots.push({ obj: mp, side });
  }

  // 6. Ultra-lightweight 3D cockpit glareshield & subtle corner pillars (visible ONLY in cockpit mode, 1 draw call)
  const cockpitGroup = new THREE.Group();
  cockpitGroup.name = 'airliner-cockpit';
  cockpitGroup.rotation.order = 'YXZ';
  cockpitGroup.position.set(0, 2.35, -24.2);
  cockpitGroup.visible = false;
  const cockpitGeo = buildCockpitFrameGeometry();
  geometries.push(cockpitGeo);
  const cockpitMesh = new THREE.Mesh(cockpitGeo, mat);
  cockpitMesh.name = 'airliner-cockpit-frame';
  cockpitMesh.frustumCulled = false;
  cockpitGroup.add(cockpitMesh);
  root.add(cockpitGroup);

  // 7. Exterior aviation lights (port red, starboard green, 2 strobes, 2 beacons, nose landing, 2 wing-root landing, tail strobe)
  const LIGHT_COUNT = 10;
  const lPos = new Float32Array(LIGHT_COUNT * 3);
  const lCol = new Float32Array(LIGHT_COUNT * 3);
  const lSize = new Float32Array(LIGHT_COUNT);
  const lAlpha = new Float32Array(LIGHT_COUNT);
  const lPosAttr = new THREE.BufferAttribute(lPos, 3).setUsage(THREE.DynamicDrawUsage);
  const lSizeAttr = new THREE.BufferAttribute(lSize, 1).setUsage(THREE.DynamicDrawUsage);
  const lAlphaAttr = new THREE.BufferAttribute(lAlpha, 1).setUsage(THREE.DynamicDrawUsage);
  lCol.set([1.0, 0.14, 0.12], 0 * 3); // Port red nav
  lCol.set([0.14, 1.0, 0.34], 1 * 3); // Starboard green nav
  lCol.set([0.96, 0.98, 1.0], 2 * 3); // Port strobe
  lCol.set([0.96, 0.98, 1.0], 3 * 3); // Starboard strobe
  lCol.set([1.0, 0.16, 0.12], 4 * 3); // Top red beacon
  lCol.set([1.0, 0.16, 0.12], 5 * 3); // Belly red beacon
  lCol.set([1.0, 0.97, 0.88], 6 * 3); // Nose gear landing light
  lCol.set([1.0, 0.96, 0.86], 7 * 3); // Tail white nav/strobe
  lCol.set([1.0, 0.97, 0.86], 8 * 3); // Port wing-root landing light
  lCol.set([1.0, 0.97, 0.86], 9 * 3); // Starboard wing-root landing light

  const lightGeo = new THREE.BufferGeometry();
  lightGeo.setAttribute('position', lPosAttr);
  lightGeo.setAttribute('aColor', new THREE.BufferAttribute(lCol, 3));
  lightGeo.setAttribute('aSize', lSizeAttr);
  lightGeo.setAttribute('aAlpha', lAlphaAttr);
  geometries.push(lightGeo);

  const lightMat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aSize;
      attribute float aAlpha;
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
        float dist = max(8.0, -mv.z);
        vColor = aColor;
        vAlpha = aAlpha;
        gl_PointSize = clamp(aSize * 420.0 / dist, 2.5, 24.0);
        gl_Position = vAlpha > 0.01 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float glow = exp(-r2 * 20.0) + 0.35 * exp(-r2 * 5.5);
        gl_FragColor = vec4(vColor * glow * 1.4, vAlpha);
      }
    `,
  });
  const lightPoints = new THREE.Points(lightGeo, lightMat);
  lightPoints.name = 'player-airliner-lights';
  lightPoints.frustumCulled = false;
  root.add(lightPoints);

  // 8. Touchdown tire rubber smoke, nose-gear puff, brake wisps & reverse-thrust mist spray (40-particle ring buffer, 1 draw call)
  const sPos = new Float32Array(SMOKE_COUNT * 3);
  const sSize = new Float32Array(SMOKE_COUNT);
  const sAlpha = new Float32Array(SMOKE_COUNT);
  const sKind = new Float32Array(SMOKE_COUNT);
  const sPosAttr = new THREE.BufferAttribute(sPos, 3).setUsage(THREE.DynamicDrawUsage);
  const sSizeAttr = new THREE.BufferAttribute(sSize, 1).setUsage(THREE.DynamicDrawUsage);
  const sAlphaAttr = new THREE.BufferAttribute(sAlpha, 1).setUsage(THREE.DynamicDrawUsage);
  const sKindAttr = new THREE.BufferAttribute(sKind, 1).setUsage(THREE.DynamicDrawUsage);
  const smokeGeo = new THREE.BufferGeometry();
  smokeGeo.setAttribute('position', sPosAttr);
  smokeGeo.setAttribute('aSize', sSizeAttr);
  smokeGeo.setAttribute('aAlpha', sAlphaAttr);
  smokeGeo.setAttribute('aKind', sKindAttr);
  geometries.push(smokeGeo);

  const smokeMat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      attribute float aSize;
      attribute float aAlpha;
      attribute float aKind;
      varying float vAlpha;
      varying float vKind;
      void main() {
        vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
        float dist = max(10.0, -mv.z);
        vAlpha = aAlpha;
        vKind = aKind;
        gl_PointSize = clamp(aSize * 750.0 / dist, 2.0, 96.0);
        gl_Position = vAlpha > 0.01 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying float vAlpha;
      varying float vKind;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float soft = exp(-r2 * mix(9.5, 13.5, vKind)) * (1.0 - smoothstep(0.14, 0.25, r2));
        vec3 tireSmoke = mix(uHorizon * 0.85, vec3(0.92, 0.93, 0.95), 0.68);
        vec3 revMist = mix(uHorizon * 0.90, vec3(0.84, 0.89, 0.96), 0.58);
        vec3 col = mix(tireSmoke, revMist, vKind) * (0.45 + 0.55 * smoothstep(-0.08, 0.18, uSunDir.y));
        gl_FragColor = vec4(col, soft * vAlpha * mix(0.58, 0.34, vKind));
      }
    `,
  });
  const smokePoints = new THREE.Points(smokeGeo, smokeMat);
  smokePoints.name = 'player-airliner-smoke';
  smokePoints.frustumCulled = false;
  smokePoints.visible = false;
  root.add(smokePoints);

  interface SmokePuff {
    x: number; y: number; z: number;
    vx: number; vy: number; vz: number;
    age: number; maxAge: number;
    baseSize: number; growSize: number;
    kind: number; // 0 = tire rubber smoke, 1 = reverse-thrust mist / brake wisp
  }
  const puffs: SmokePuff[] = Array.from({ length: SMOKE_COUNT }, () => ({
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
    age: 99, maxAge: 1.6, baseSize: 2.4, growSize: 7.5, kind: 0,
  }));
  let nextPuff = 0;

  const localVec = new THREE.Vector3();
  const lightLocalCoords: readonly [number, number, number, boolean][] = [
    [-30.0, 3.25, 9.7, true],   // 0: Port red wingtip (flex-synced)
    [30.0, 3.25, 9.7, true],    // 1: Starboard green wingtip (flex-synced)
    [-30.1, 3.30, 10.2, true],  // 2: Port strobe (flex-synced)
    [30.1, 3.30, 10.2, true],   // 3: Starboard strobe (flex-synced)
    [0, 3.25, -2.0, false],     // 4: Top red beacon
    [0, -3.15, 2.5, false],     // 5: Belly red beacon
    [0, -2.6, -21.8, false],    // 6: Nose gear landing light
    [0, 1.35, 28.4, false],     // 7: Tail white strobe/nav
    [-4.2, -1.15, -6.9, true],  // 8: Port wing-root landing light (flex-synced)
    [4.2, -1.15, -6.9, true],   // 9: Starboard wing-root landing light (flex-synced)
  ];

  let elapsed = 0;
  let bogieTiltRad = 11 * RAD;
  let mainTireSpin = 0;
  let noseTireSpin = 0;
  let mainWheelAngVel = 0;
  let noseWheelAngVel = 0;
  let brakeWispAccum = 0;
  let revSprayAccum = 0;
  let wispSideToggle = 1;

  const emitPuff = (
    state: AirlinerFlightState,
    sx: number,
    sy: number,
    lx: number,
    ly: number,
    lz: number,
    dvxMps: number,
    dvyMps: number,
    dvzMps: number,
    inheritVel: number,
    maxAge: number,
    baseSize: number,
    growSize: number,
    kind: number,
  ) => {
    localVec.set(lx, ly, lz).applyMatrix4(planeRoot.matrix);
    const p = puffs[nextPuff++ % SMOKE_COUNT];
    // Store puff in Float64 canonical Kyoto-local coordinates so floating-origin latitude
    // scaling never stretches or drifts puffs along the runway at Okinawa (26N) or Sapporo (43N).
    p.x = state.x + localVec.x / sx;
    p.y = state.y + localVec.y;
    p.z = state.z + localVec.z / sy;
    p.vx = state.vx * inheritVel + dvxMps / sx;
    p.vy = dvyMps;
    p.vz = state.vz * inheritVel + dvzMps / sy;
    p.age = 0;
    p.maxAge = maxAge;
    p.baseSize = baseSize;
    p.growSize = growSize;
    p.kind = kind;
  };

  const spawnMainTouchdownSmoke = (state: AirlinerFlightState, sx: number, sy: number) => {
    planeRoot.updateMatrix();
    const sinkMps = clamp(state.touchdown?.sinkMps ?? 1.5, 0.5, 6.0);
    const intensity = smooth01(sinkMps, 0.6, 4.5);
    const count = 8 + Math.round(intensity * 6);
    for (let burst = 0; burst < count; burst++) {
      const side = burst % 2 === 0 ? -1 : 1;
      const zOff = 1.6 + ((burst % 4) - 1.5) * 0.48;
      const lateralV = side * (1.4 + (burst % 3) * 0.55 + intensity * 0.9);
      emitPuff(
        state,
        sx,
        sy,
        side * 4.85,
        -3.95,
        zOff,
        lateralV,
        1.65 + (burst % 3) * 0.58 + intensity * 0.85,
        0,
        0.16,
        1.45 + (burst % 3) * 0.30 + intensity * 0.35,
        2.3 + intensity * 1.1,
        7.4 + intensity * 3.6,
        0,
      );
    }
  };

  const spawnNoseTouchdownSmoke = (state: AirlinerFlightState, sx: number, sy: number) => {
    planeRoot.updateMatrix();
    for (let i = 0; i < 4; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      emitPuff(
        state,
        sx,
        sy,
        side * 0.42,
        -4.02,
        -21.2 + (i - 1.5) * 0.25,
        side * (1.2 + i * 0.3),
        1.25 + (i % 2) * 0.45,
        0,
        0.18,
        1.15 + (i % 2) * 0.22,
        1.7,
        5.2,
        0,
      );
    }
  };

  return {
    group: root,
    setVisible(visible: boolean) {
      root.visible = visible;
      if (!visible) {
        for (const p of puffs) p.age = 99;
        smokePoints.visible = false;
      }
    },
    update(state, dtSec, reducedMotion, scaleX, scaleZ, camRollDeg) {
      const dt = clamp(dtSec, 0, 0.1);
      elapsed += dt;
      const { sx, sy } = resolveAirlinerRenderScale(state.x, state.z, scaleX, scaleZ);

      // Keep planeRoot at local (0, 0, 0) so nav/strobe light sprites and smoke puffs sit near zero
      // with full Float32 precision everywhere in Japan; root holds the world/render anchor.
      root.position.set(state.x, state.y, state.z);
      planeRoot.position.set(0, 0, 0);
      planeRoot.rotation.set(state.pitchDeg * RAD, -state.yawDeg * RAD, -state.bankDeg * RAD);

      // Dynamic aeroelastic wing flex uniform (1.0 in 1G cruise, up to ~2.2 in high-G pull-up, negative droop on ground)
      const flex = Number.isFinite(state.wingFlex)
        ? clamp(state.wingFlex as number, -0.85, 2.35)
        : state.phase === 'flying'
          ? 1.0
          : -0.18;
      uniforms.uWingFlex.value = flex;

      // Landing gear oleo squat, bay doors (inner main doors open in transit and close flush when locked down), bogie tilt & tire spin
      const g = clamp(state.gearDeploy, 0, 1);
      uniforms.uGearSquat.value = clamp(state.gearSquat, 0, 1);
      uniforms.uGearDoor.value = smooth01(g, 0.02, 0.46);
      uniforms.uInnerGearDoor.value = smooth01(g, 0.02, 0.24) * (1 - smooth01(g, 0.78, 0.98));

      const onGround = state.phase === 'rollout' || state.phase === 'stopped' || state.phase === 'takeoff';
      const targetBogieTilt = onGround ? 0 : 11 * RAD;
      bogieTiltRad += (targetBogieTilt - bogieTiltRad) * (1 - Math.exp(-(onGround ? 18 : 4.5) * dt));
      uniforms.uBogieTilt.value = bogieTiltRad;

      if (!reducedMotion) {
        const noseDown = typeof state.noseGearDown === 'boolean' ? state.noseGearDown : onGround && state.pitchDeg < 1.2;
        if (onGround) {
          mainWheelAngVel = state.speed / 0.54;
          noseWheelAngVel = noseDown ? state.speed / 0.42 : noseWheelAngVel * Math.exp(-1.2 * dt);
        } else {
          // Wheels coast smoothly to a stop after liftoff before retracting into wheel wells
          mainWheelAngVel *= Math.exp(-0.9 * dt);
          noseWheelAngVel *= Math.exp(-1.4 * dt);
        }
        mainTireSpin = (mainTireSpin + mainWheelAngVel * dt) % (Math.PI * 2);
        noseTireSpin = (noseTireSpin + noseWheelAngVel * dt) % (Math.PI * 2);
      }
      uniforms.uTireSpin.value = mainTireSpin;
      uniforms.uNoseTireSpin.value = noseTireSpin;

      const landingLightAmt = g > 0.35 || (state.phase === 'flying' && state.wheelAgl < 420)
        ? state.phase === 'stopped'
          ? 0.35
          : 1.0
        : 0.0;
      uniforms.uLandingGlow.value = landingLightAmt;

      // Sync turbofans & translating chevron thrust-reverser sleeves along flexing wings
      const engFlexY = wingFlexDisp(9.8, flex);
      const engFlexSlope = wingFlexSlope(9.8, flex);
      for (let i = 0; i < fans.length; i++) {
        const fItem = fans[i];
        fItem.mesh.position.y = fItem.baseY + engFlexY;
        fItem.mesh.rotation.z = reducedMotion ? 0 : state.fanPhase;

        const rItem = reversers[i];
        rItem.mesh.position.y = rItem.baseY + engFlexY;
        rItem.mesh.position.z = rItem.baseZ + state.reverser * 0.92;
        rItem.mesh.rotation.z = rItem.side * engFlexSlope;
      }

      // Sync swept flexing Fowler flaps, 6-panel segmented spoilers (inboard ground + outboard roll-mixed), ailerons & tail
      uniforms.uFlapDeploy.value = clamp(state.flapsDeploy, 0, 1);
      const sp = clamp(state.spoilers, 0, 1);
      const spInBase = onGround ? sp : sp * 0.58;
      const spOutBase = onGround ? sp : sp * 0.76;
      const rollSpoilL = !onGround ? clamp((-state.aileron - 0.12) * 0.48, 0, 0.42) : 0;
      const rollSpoilR = !onGround ? clamp((state.aileron - 0.12) * 0.48, 0, 0.42) : 0;
      uniforms.uSpoilers.value.set(
        clamp(spInBase, 0, 1),
        clamp(spOutBase + rollSpoilL, 0, 1),
        clamp(spInBase, 0, 1),
        clamp(spOutBase + rollSpoilR, 0, 1),
      );
      uniforms.uAileron.value = clamp(state.aileron, -1, 1);
      uniforms.uElevator.value = clamp(state.elevator, -1, 1);
      uniforms.uRudder.value = clamp(state.rudder, -1, 1);

      // Retractable landing gear pivots (oleo squat & bogie tilt handled smoothly in vertex shader)
      const gearVis = g > 0.02;
      noseGearPivot.visible = gearVis;
      if (gearVis) {
        noseGearPivot.rotation.x = (1 - g) * -1.55;
        noseGearPivot.rotation.y = state.phase === 'rollout' || state.phase === 'takeoff' ? -state.rudder * 0.42 : 0;
      }
      for (const mp of mainGearPivots) {
        mp.obj.visible = gearVis;
        if (gearVis) {
          mp.obj.rotation.z = mp.side * (1 - g) * -1.48;
        }
      }

      // 3D cockpit glareshield & subtle corner pillars (visible ONLY in cockpit mode, synced to actual camera roll & reducedMotion)
      const isCockpit = state.cameraMode === 'cockpit';
      cockpitGroup.visible = isCockpit;
      if (isCockpit) {
        const yawRad = state.yawDeg * RAD;
        const pitchRad = state.pitchDeg * RAD;
        const sinY = Math.sin(yawRad), cosY = Math.cos(yawRad);
        const cosP = Math.cos(pitchRad), sinP = Math.sin(pitchRad);
        const fx = sinY * cosP, fy = sinP, fz = -cosY * cosP;
        const ux = -sinY * sinP, uy = cosP, uz = cosY * sinP;
        const frameRollDeg = reducedMotion
          ? 0
          : typeof camRollDeg === 'number' && Number.isFinite(camRollDeg)
            ? camRollDeg
            : state.bankDeg * 0.45;
        cockpitGroup.position.set(fx * 24.2 + ux * 2.35, fy * 24.2 + uy * 2.35, fz * 24.2 + uz * 2.35);
        cockpitGroup.rotation.set(pitchRad, -yawRad, frameRollDeg === 0 ? 0 : -frameRollDeg * RAD);
      }

      // Update root-local aviation lights (wingtip & wing-root sprites ride the exact wing-flex curve!)
      planeRoot.updateMatrix();
      const nightBoost = 0.42 + 0.58 * clamp(env.uCity.value * 1.5, 0, 1);
      const strobeWave = (elapsed * 1.1) % 1;
      const strobe = strobeWave < 0.08 || (strobeWave > 0.16 && strobeWave < 0.24) ? 1.0 : 0.08;
      const beacon = Math.sin(elapsed * 3.8) > 0.62 ? 1.0 : 0.1;
      const noseLandOn = g > 0.5 && state.phase !== 'stopped' ? 1.0 : 0.0;
      const wingLandOn = landingLightAmt * (0.72 + 0.28 * nightBoost);

      const sizes = [3.6, 3.6, 4.6, 4.6, 4.2, 4.2, 6.8, 3.6, 6.2, 6.2];
      const alphas = [
        nightBoost,
        nightBoost,
        strobe * Math.max(0.55, nightBoost),
        strobe * Math.max(0.55, nightBoost),
        beacon * Math.max(0.45, nightBoost),
        beacon * Math.max(0.45, nightBoost),
        noseLandOn,
        strobe * 0.8 * nightBoost,
        wingLandOn,
        wingLandOn,
      ];
      for (let i = 0; i < LIGHT_COUNT; i++) {
        const c = lightLocalCoords[i];
        const dyFlex = c[3] ? wingFlexDisp(Math.abs(c[0]), flex) : 0;
        localVec.set(c[0], c[1] + dyFlex, c[2]).applyMatrix4(planeRoot.matrix);
        lPos[i * 3] = localVec.x;
        lPos[i * 3 + 1] = localVec.y;
        lPos[i * 3 + 2] = localVec.z;
        lSize[i] = sizes[i];
        lAlpha[i] = alphas[i];
      }
      lPosAttr.needsUpdate = true;
      lSizeAttr.needsUpdate = true;
      lAlphaAttr.needsUpdate = true;

      // Touchdown tire smoke bursts, nose-gear puff, rollout brake wisps & reverse-thrust mist spray
      if (!reducedMotion) {
        if (state.justTouchedDown) {
          spawnMainTouchdownSmoke(state, sx, sy);
        }
        if (state.justNoseTouchedDown) {
          spawnNoseTouchdownSmoke(state, sx, sy);
        }
        if (state.phase === 'rollout' && state.speed > 18 && state.spoilers > 0.4) {
          brakeWispAccum += dt;
          if (brakeWispAccum >= 0.11) {
            brakeWispAccum = 0;
            wispSideToggle = -wispSideToggle;
            emitPuff(
              state,
              sx,
              sy,
              wispSideToggle * 4.85,
              -4.02,
              1.95,
              wispSideToggle * 1.1,
              0.95,
              0,
              0.12,
              0.85,
              1.5,
              4.2,
              0,
            );
          }
        } else {
          brakeWispAccum = 0;
        }
        if (state.phase === 'rollout' && state.reverser > 0.35 && state.speed > 26) {
          revSprayAccum += dt;
          if (revSprayAccum >= 0.055) {
            revSprayAccum = 0;
            const revStr = clamp((state.reverser - 0.35) / 0.65, 0, 1);
            const yawRad = state.yawDeg * RAD;
            const rightX = Math.cos(yawRad);
            const rightZ = Math.sin(yawRad);
            const fwdX = Math.sin(yawRad);
            const fwdZ = -Math.cos(yawRad);
            for (const side of [-1, 1] as const) {
              const outSpd = side * (3.2 + revStr * 3.4);
              const fwdSpd = 2.5 + revStr * 3.0;
              emitPuff(
                state,
                sx,
                sy,
                side * 9.8,
                -2.10 + engFlexY - 0.25,
                -3.55,
                rightX * outSpd + fwdX * fwdSpd,
                -0.65,
                rightZ * outSpd + fwdZ * fwdSpd,
                0.28,
                0.62 + revStr * 0.24,
                2.0,
                6.2,
                1,
              );
            }
          }
        } else {
          revSprayAccum = 0;
        }
      }

      let anySmoke = false;
      for (let i = 0; i < SMOKE_COUNT; i++) {
        const p = puffs[i];
        if (p.age < p.maxAge) {
          p.age += dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.z += p.vz * dt;
          const dragRate = p.kind > 0.5 ? 2.4 : 1.5;
          p.vx *= Math.exp(-dragRate * dt);
          p.vz *= Math.exp(-dragRate * dt);
          if (p.kind > 0.5) p.vy += 1.4 * dt; // reverse-thrust mist curls gently upward off runway
          const life = clamp(1 - p.age / p.maxAge, 0, 1);
          sPos[i * 3] = (p.x - state.x) * sx;
          sPos[i * 3 + 1] = p.y - state.y;
          sPos[i * 3 + 2] = (p.z - state.z) * sy;
          sSize[i] = p.baseSize + (1 - life) * p.growSize;
          sAlpha[i] = life * life;
          sKind[i] = p.kind;
          if (sAlpha[i] > 0.01) anySmoke = true;
        } else {
          sAlpha[i] = 0;
        }
      }
      smokePoints.visible = anySmoke;
      if (anySmoke) {
        sPosAttr.needsUpdate = true;
        sSizeAttr.needsUpdate = true;
        sAlphaAttr.needsUpdate = true;
        sKindAttr.needsUpdate = true;
      }
    },
    dispose() {
      for (const g of geometries) g.dispose();
      mat.dispose();
      depthMat.dispose();
      lightMat.dispose();
      smokeMat.dispose();
    },
  };
}
