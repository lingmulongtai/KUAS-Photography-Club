import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ENV_GLSL, type Env } from './env';
import { M_PER_DEG_LAT, M_PER_DEG_LON, fromLocal } from './geo';
import { KANSAI_BLEND_BAND_M, KANSAI_CORE_BOX, distOutsideBox, tileMetresPerDegree } from './render-origin';
import { SHADOW_LAYER } from './shadow';
import type { AirlinerFlightState } from './airliner-flight';
import { computeAirlinerContrailStrength, createAirlinerContrailRig } from './airliner-contrail';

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
const WING_SILVER: RGB = [0.36, 0.39, 0.44];
const LIVERY_NAVY: RGB = [0.015, 0.047, 0.123];
const INTAKE_METAL: RGB = [0.38, 0.41, 0.46];
const CHROME_OLEO: RGB = [0.60, 0.63, 0.68];
const ALLOY_HUB: RGB = [0.42, 0.45, 0.50];
const FAN_BLADE: RGB = [0.055, 0.065, 0.085];
const CASCADE_DARK: RGB = [0.055, 0.062, 0.075];
const EXHAUST_DARK: RGB = [0.11, 0.12, 0.15];
const GEAR_STRUT: RGB = [0.27, 0.30, 0.34];
const TIRE_RUBBER: RGB = [0.030, 0.033, 0.038];
const SPOILER_DARK: RGB = [0.11, 0.13, 0.16];
const COCKPIT_TRIM: RGB = [0.055, 0.062, 0.076];

interface WingSection {
  x: number;
  y: number;
  zLead: number;
  zTrail: number;
  thick: number;
}

type Point = [number, number, number];
type Hand = -1 | 1;

// The same section and chord samples drive both sides of every hinge and skin joint.
const WING_STATIONS: readonly WingSection[] = [
  { x: 2.2, y: -1.45, zLead: -7.5, zTrail: 4.1, thick: 1.48 },
  { x: 5.6, y: -1.16, zLead: -6.1, zTrail: 4.2, thick: 1.24 },
  { x: 9.8, y: -0.72, zLead: -4.0, zTrail: 4.5, thick: 0.96 },
  { x: 14.8, y: -0.08, zLead: -1.4, zTrail: 5.3, thick: 0.74 },
  { x: 19.6, y: 0.68, zLead: 1.3, zTrail: 6.5, thick: 0.54 },
  { x: 23.8, y: 1.48, zLead: 3.7, zTrail: 7.7, thick: 0.40 },
  { x: 26.8, y: 2.19, zLead: 5.68, zTrail: 8.67, thick: 0.29 },
  { x: 28.4, y: 2.69, zLead: 7.08, zTrail: 9.36, thick: 0.22 },
  { x: 29.6, y: 3.12, zLead: 8.64, zTrail: 10.04, thick: 0.14 },
  { x: 30.05, y: 3.30, zLead: 9.81, zTrail: 10.39, thick: 0.075 },
];

const HSTAB_STATIONS: readonly WingSection[] = [
  { x: 0.85, y: 1.08, zLead: 19.8, zTrail: 25.0, thick: 0.56 },
  { x: 5.6, y: 1.58, zLead: 22.6, zTrail: 26.2, thick: 0.34 },
  { x: 9.6, y: 2.05, zLead: 25.35, zTrail: 27.44, thick: 0.20 },
  { x: 10.1, y: 2.12, zLead: 25.93, zTrail: 27.56, thick: 0.11 },
];

// The fin is a symmetric foil with its span and thickness axes exchanged.
const VFIN_STATIONS: readonly WingSection[] = [
  { x: 1.35, y: 0, zLead: 14.6, zTrail: 24.8, thick: 1.28 },
  { x: 2.8, y: 0, zLead: 16.7, zTrail: 25.2, thick: 1.02 },
  { x: 3.35, y: 0, zLead: 18.65, zTrail: 25.36, thick: 0.92 },
  { x: 4.1, y: 0, zLead: 19.64, zTrail: 25.58, thick: 0.84 },
  { x: 7.8, y: 0, zLead: 22.38, zTrail: 26.68, thick: 0.63 },
  { x: 12.6, y: 0, zLead: 25.81, zTrail: 28.03, thick: 0.35 },
  { x: 13.8, y: 0, zLead: 26.78, zTrail: 28.30, thick: 0.20 },
];

const SPOILER_SPANS = [
  [3.85, 5.59], [5.64, 7.47], [7.52, 9.34],
  [11.60, 14.39], [14.44, 17.24], [17.29, 20.14],
] as const;

function sampleWingSections(stations: readonly WingSection[], x: number): WingSection {
  if (x <= stations[0].x) return stations[0];
  const last = stations[stations.length - 1];
  if (x >= last.x) return last;
  const i = stations.findIndex(s => s.x >= x);
  const a = stations[i - 1], b = stations[i];
  const prev = stations[Math.max(0, i - 2)], next = stations[Math.min(stations.length - 1, i + 1)];
  const dx = b.x - a.x, t = (x - a.x) / dx;
  // Cubic Hermite interpolation keeps sweep and dihedral continuous through the rake.
  const curve = (key: keyof WingSection) => {
    const m0 = (b[key] - prev[key]) / (b.x - prev.x);
    const m1 = (next[key] - a[key]) / (next.x - a.x);
    return a[key] + (b[key] - a[key]) * t * t * (3 - 2 * t)
      + dx * t * (1 - t) * ((1 - t) * m0 - t * m1);
  };
  return { x, y: curve('y'), zLead: curve('zLead'), zTrail: curve('zTrail'), thick: curve('thick') };
}

function wingChordZ(s: WingSection, u: number): number {
  return s.zLead + u * (s.zTrail - s.zLead);
}

function profile(u: number, face: number, cambered: boolean) {
  const camber = cambered ? u * (1 - u) * (0.52 - 0.42 * u) : 0;
  return camber + face * Math.sqrt(u) * (1 - u) * (1.50 - 0.55 * u);
}

// Surface shader classes stored in aSurf
const MAT_PAINT = 0;
const MAT_METAL = 1;
const MAT_CABIN = 3;
const MAT_RUBBER = 4;
const MAT_COCKPIT = 5;
const MAT_WING = 6;
const MAT_FIN = 7;
const MAT_BAY = 8;
const MAT_SPINNER = 9;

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
  payload?: number[],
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
  const an = payload ? new Float32Array(payload) : new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    col[i * 3] = rgb[0];
    col[i * 3 + 1] = rgb[1];
    col[i * 3 + 2] = rgb[2];
    sf[i] = surf;
    if (payload) continue;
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

interface SkinVertex {
  p: Point;
  n?: Point;
  a?: AnimVec4;
}

// Emit a parametric patch. Share tangents across paint and control boundaries, but
// start a new patch for a cut edge, end rib or spar so those creases stay sharp.
function patch(
  rows: SkinVertex[][], color: RGB, surf: number, flip = false, closed = false,
  omit?: (row: number, column: number) => boolean,
): THREE.BufferGeometry {
  const pos: number[] = [], normals: number[] = [], anim: number[] = [];
  const m = rows[0].length;
  const chord = new THREE.Vector3(), span = new THREE.Vector3(), start = new THREE.Vector3();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    for (let j = 0; j < m; j++) {
      const v = row[j];
      if (v.n) continue;
      const l = row[j - 1] ?? row[closed ? m - 1 : j];
      const r = row[j + 1] ?? row[closed ? 0 : j];
      const f = (rows[i - 1] ?? rows[i])[j], b = (rows[i + 1] ?? rows[i])[j];
      chord.fromArray(r.p).sub(start.fromArray(l.p));
      span.fromArray(b.p).sub(start.fromArray(f.p));
      v.n = chord.cross(span).normalize().multiplyScalar(flip ? -1 : 1).toArray();
    }
  }
  const emit = (v: SkinVertex) => {
    pos.push(...v.p);
    normals.push(...v.n!);
    anim.push(...(v.a ?? ANIM_AIRFRAME));
  };
  const tri = (a: SkinVertex, b: SkinVertex, c: SkinVertex) => {
    if (a.p === b.p || b.p === c.p || c.p === a.p) return;
    emit(a); emit(flip ? c : b); emit(flip ? b : c);
  };
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i - 1], s = rows[i];
    for (let j = 0; j < (closed ? m : m - 1); j++) {
      if (omit?.(i - 1, j)) continue;
      const k = (j + 1) % m;
      tri(r[j], r[k], s[k]);
      tri(r[j], s[k], s[j]);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return tagGeo(geo, color, surf, ANIM_AIRFRAME, anim);
}

function join(parts: THREE.BufferGeometry[]) {
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

const CUT = 0.745;
const SPOILER_HINGE = 0.555;
const ENGINE_X = 9.8, ENGINE_Y = -2.23, ENGINE_Z = -6.05;

function buildLiftingSurfaces() {
  const fixed: THREE.BufferGeometry[] = [], flaps: THREE.BufferGeometry[] = [];
  const spoilers: THREE.BufferGeometry[] = [], ailerons: THREE.BufferGeometry[] = [];
  const tail: THREE.BufferGeometry[] = [], doors: THREE.BufferGeometry[] = [];

  function foil(stations: readonly WingSection[], side: Hand, xs: number[]) {
    const wing = stations === WING_STATIONS, fin = stations === VFIN_STATIONS;
    const hand = fin ? -1 : side;
    const color = fin ? LIVERY_NAVY : WING_SILVER;
    const material = fin ? MAT_FIN : wing ? MAT_WING : MAT_PAINT;
    const orient = (x: number, y: number, z: number): Point => fin ? [y, x, z] : [side * x, y, z];
    const at = (x: number) => sampleWingSections(stations, x);
    const point = (s: WingSection, u: number, face: number) =>
      orient(s.x, s.y + s.thick * profile(u, face, wing), wingChordZ(s, u));
    const section = (x: number) => {
      const s = at(x), l = at(Math.max(xs[0], x - 0.002)), r = at(Math.min(xs[xs.length - 1], x + 0.002));
      const vertex = (u: number, face: number, a: AnimVec4 = ANIM_AIRFRAME): SkinVertex => {
        // Surface derivatives, independent of the sampling density on either side of a seam.
        const shape = profile(u, face, wing);
        const dx = r.x - l.x;
        const dy = r.y - l.y + (r.thick - l.thick) * shape;
        const dz = wingChordZ(r, u) - wingChordZ(l, u);
        const lo = Math.max(0, u - 0.0001), hi = Math.min(1, u + 0.0001);
        const ny = u === 0 ? 0 : face * (s.zTrail - s.zLead) * (hi - lo);
        const nz = u === 0 ? -1 : -face * s.thick * (profile(hi, face, wing) - profile(lo, face, wing));
        const n = orient(-(ny * dy + nz * dz) / dx, ny, nz);
        normalizeVec3(n);
        return { p: point(s, u, face), n, a };
      };
      return { s, vertex };
    };
    const sections = xs.map(section);
    const leading = wing ? [0, 0.006, 0.024, 0.068, 0.14, 0.25, 0.39, SPOILER_HINGE]
      : [0, 0.012, 0.065, 0.19, 0.37, SPOILER_HINGE];
    const deck = [SPOILER_HINGE, 0.646, CUT];
    const aft = [CUT, 0.80, 0.90, 0.97, 1];
    for (const face of [1, -1]) {
      const us = wing && face === 1 ? leading : [...leading, ...deck.slice(1)];
      const skin = sections.map(r => us.map(u => r.vertex(u, face)));
      const cutDoor = wing && face < 0;
      fixed.push(patch(skin, color, material, hand * face < 0, false,
        (i, j) => cutDoor && xs[i] >= 4.28 && xs[i] < 5.64 && us[j] >= SPOILER_HINGE));
      if (cutDoor) {
        const opening = skin.slice(xs.indexOf(4.28), xs.indexOf(5.64) + 1).map(row => row.slice(-3));
        const hinge = opening[opening.length - 1];
        doors.push(patch(opening.map(row => row.map((v, j) => ({
          ...v, a: [6, hinge[j].p[0], hinge[j].p[1], side] as AnimVec4,
        }))), WING_SILVER, MAT_WING, side > 0));
        fixed.push(patch(opening, CASCADE_DARK, MAT_BAY, side > 0).translate(0, 0.14, 0));
      }
    }

    if (wing) {
      for (let i = 1; i < xs.length; i++) {
        const mid = (xs[i - 1] + xs[i]) * 0.5;
        const panel = SPOILER_SPANS.findIndex(([lo, hi]) => mid > lo && mid < hi);
        const pair = sections.slice(i - 1, i + 1);
        const tag = side * (panel < 3 ? 1 : 2);
        const lid = pair.map(({ s, vertex }) => {
          const a: AnimVec4 = panel < 0 ? ANIM_AIRFRAME
            : [9, point(s, SPOILER_HINGE, 1)[1], wingChordZ(s, SPOILER_HINGE), tag];
          return deck.map(u => vertex(u, 1, a));
        });
        // The lid IS this piece of the upper skin. There is no static skin behind it.
        (panel < 0 ? fixed : spoilers).push(patch(lid, color, material, side < 0));
        if (panel < 0) continue;
        const bay = pair.map(({ s }) => deck.map(u => {
          const p = point(s, u, 1);
          p[1] -= s.thick * 0.17;
          return { p, a: [13, 0, 0, tag] as AnimVec4 };
        }));
        fixed.push(patch(bay, CASCADE_DARK, MAT_BAY, side < 0));
        // One ram per panel, anchored to the bay floor. Its other end follows
        // the rotating lid. Keep both ends clipped away with the closed bay.
        const [lo, hi] = SPOILER_SPANS[panel];
        if (xs[i - 1] === lo) {
          const s = at((lo + hi) / 2);
          const hinge = point(s, SPOILER_HINGE, 1);
          const ram = [false, true].map(moving => Array.from({ length: 7 }, (_, k): SkinVertex => {
            const angle = k * 2 * Math.PI / 7;
            const r = moving ? 0.034 : 0.058;
            const p = point(s, moving ? 0.678 : 0.59, 1);
            p[0] += r * Math.cos(angle);
            p[1] -= (moving ? 0.014 : 0.18 * s.thick);
            p[2] -= r * Math.sin(angle);
            return { p, a: [14, hinge[1], moving ? hinge[2] : 0, tag] };
          }));
          spoilers.push(patch(ram, ALLOY_HUB, MAT_METAL, false, true));
        }
        const rim = lid.map(row => row.map(v => ({ p: v.p, a: [13, 0, 0, tag] as AnimVec4 })));
        for (const j of [0, 2]) {
          fixed.push(patch(rim.map((row, k) => [row[j], { ...bay[k][j], n: undefined }]),
            SPOILER_DARK, MAT_BAY, (side < 0) !== (j === 0)));
        }
        for (const k of [0, 1]) {
          if (xs[i - 1 + k] !== SPOILER_SPANS[panel][k]) continue;
          fixed.push(patch([rim[k].map(v => ({ ...v, n: undefined })), bay[k].map(v => ({ ...v, n: undefined }))],
            SPOILER_DARK, MAT_BAY, (side < 0) !== (k === 0)));
        }
      }
    }

    // Recess the spar behind the skin lips. The rounded flap nose fits inside
    // the recess, touching only the two perimeter lines when retracted.
    const nose = (s: WingSection, inset: number): Point =>
      orient(s.x, s.y + s.thick * profile(CUT, 0, wing), wingChordZ(s, CUT) - s.thick * inset);
    fixed.push(patch(sections.map(({ s }) => [
      { p: point(s, CUT, 1) }, { p: nose(s, 0.19) }, { p: point(s, CUT, -1) },
    ]), [0.23, 0.27, 0.32], MAT_PAINT, hand < 0));

    const run = (start: number, end: number, mode: number, target: THREE.BufferGeometry[], flaperon = false) => {
      const rows = sections.filter(({ s }) => s.x >= start && s.x <= end).map(({ s, vertex }) => {
        const chord = s.zTrail - s.zLead;
        const a: AnimVec4 = mode === 0 ? ANIM_AIRFRAME : [
          mode, s.y + s.thick * profile(CUT, 0, wing), wingChordZ(s, CUT),
          mode === 8 ? chord * (flaperon ? -0.054 : 0.092) : side * s.thick,
        ];
        return { s, a, top: aft.map(u => vertex(u, 1, a)), bottom: aft.map(u => vertex(u, -1, a)) };
      });
      target.push(patch(rows.map(r => r.top), color, material, hand < 0));
      target.push(patch(rows.map(r => r.bottom), color, material, hand > 0));
      target.push(patch(rows.map(({ s, a }) => [
        { p: point(s, CUT, 1), a }, { p: nose(s, 0.095), a }, { p: point(s, CUT, -1), a },
      ]), WING_SILVER, MAT_PAINT, hand > 0));
      for (const k of [0, rows.length - 1]) {
        const { s, a, top, bottom } = rows[k];
        const endPoint = top[top.length - 1].p;
        const fore = nose(s, 0.095);
        const rib = [top, bottom].map(row => [{ p: fore, a }, ...row.map(v => ({ p: v.p, a }))]);
        rib[1][aft.length].p = endPoint;
        target.push(patch(rib, WING_SILVER, MAT_PAINT, (k === 0) !== (hand > 0)));
      }
    };
    if (wing) {
      run(2.2, 3.58, 0, fixed);
      run(3.595, 9.4, 8, flaps);
      run(9.415, 11.49, 8, flaps, true);
      run(11.505, 21.14, 8, flaps);
      run(21.155, 27.18, 10, ailerons);
      run(27.195, 30.05, 0, fixed);
    } else {
      run(xs[0], xs[xs.length - 1], fin ? 12 : 11, tail);
    }
    // Tip rib, independent of the upper and lower skin normals.
    const tip = sections[sections.length - 1].s;
    const edge = point(tip, 0, 0);
    fixed.push(patch([1, -1].map(face => [
      { p: edge }, ...[...leading.slice(1), ...deck.slice(1)].map(u => ({ p: point(tip, u, face) })),
    ]), color, material, hand > 0));
  }

  for (const side of [-1, 1] as const) {
    const xs = [2.2, 3.58, 3.595, 4.28, ...SPOILER_SPANS.flat(), 9.4, 9.415, 10.45, 11.49, 11.505,
      13.1, 15.85, 18.7, 21.14, 21.155, 22.6, 23.8, 25.4, 26.8, 27.18, 27.195,
      27.9, 28.4, 28.95, 29.35, 29.6, 29.84, 29.98, 30.05];
    foil(WING_STATIONS, side, xs.sort((a, b) => a - b));
    foil(HSTAB_STATIONS, side, [0.85, 2, 3.7, 5.6, 7.6, 9, 9.6, 10.1]);
  }
  foil(VFIN_STATIONS, 1, [1.35, 2.3, 2.8, 3.1, 3.35, 3.65, 4.1, 5.4, 7.8, 10.2, 12.6, 13.55, 13.8]);
  return { fixed: join(fixed), doors, flaps: join(flaps), spoilers: join(spoilers), ailerons: join(ailerons), tail: join(tail) };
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
  const segs = 20;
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

  const bearing = new THREE.CylinderGeometry(rInner * 0.42, rInner * 0.42, width * 0.99, 10);
  bearing.rotateZ(Math.PI / 2).translate(cx, cy, cz);
  parts.push(tagGeo(bearing, GEAR_STRUT, MAT_METAL, anim));

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

// Build the Kármán fairing as part of the fuselage cross section. This keeps
// continuous normals through the lower cheeks instead of intersecting two shells.
function buildBody(doors: THREE.BufferGeometry[]) {
  const stations: Point[] = [
    [-28.35, 0, -0.72], [-28.31, 0.28, -0.71], [-28.19, 0.54, -0.69],
    [-27.96, 0.81, -0.66], [-27.60, 1.09, -0.60], [-27.10, 1.39, -0.54],
    [-26.5, 1.68, -0.48], [-25.92, 1.9, -0.40], [-25.4, 2.07, -0.28],
    [-24.8, 2.24, -0.16], [-24.1, 2.42, -0.08], [-23.2, 2.61, -0.025],
    [-22.32, 2.74, 0], [-19.98, 2.88, 0], [-18.1, 2.90, 0], [-12, 2.90, 0],
    [-10, 2.90, 0], [-8.4, 2.90, 0], [-6.5, 2.90, 0], [-4.8, 2.90, 0],
    [-2.1, 2.90, 0], [0.3, 2.90, 0], [2.9, 2.90, 0], [4, 2.90, 0], [5.7, 2.90, 0],
    [7.5, 2.90, 0], [9.7, 2.89, 0.01], [12.6, 2.83, 0.065],
    [15.4, 2.7, 0.18], [18.1, 2.46, 0.39], [20.9, 2.08, 0.67],
    [23.4, 1.60, 0.91], [25.45, 1.13, 1.10], [27, 0.72, 1.24],
    [27.8, 0.47, 1.3], [28.15, 0.31, 1.31],
  ];
  const tip: Point = [0, -0.72, -28.35];
  const rings = stations.map(([z, r, y]) => Array.from({ length: 40 }, (_, k): SkinVertex => {
    if (r === 0) return { p: tip, n: [0, 0, -1] };
    const a = k * Math.PI / 20, c = Math.cos(a), h = Math.sin(a);
    const belly = smooth01(z, -10, -4.8) * (1 - smooth01(z, 4, 10));
    const cheek = Math.exp(-((h + 0.49) ** 2) / 0.062);
    const x = c * (r * (1 + 0.023 * h) + belly * (1.12 * cheek + 0.48 * smooth01(-h, 0.4, 0.9)));
    return { p: [x, y + h * (r * (1.04 + 0.015 * h) + 0.34 * belly * smooth01(-h, 0.5, 1)), z] };
  }));
  // Cut the actual belly panels out of the loft. Their outer hinge and skin
  // normals are sampled at both ends, including the taper beneath the cockpit.
  const wells = [
    { i: stations.findIndex(([z]) => z === -22.32), count: 2, mode: 6 },
    { i: stations.findIndex(([z]) => z === 0.3), count: 3, mode: 7 },
  ];
  const shell = patch(rings, FUSE_WHITE, MAT_CABIN, false, true, (i, k) =>
    wells.some(w => w.i === i && k >= 30 - w.count && k < 30 + w.count));
  const parts = [shell];
  for (const { i, count, mode } of wells) {
    for (const side of [-1, 1] as const) {
      const start = side < 0 ? 30 - count : 30;
      const door = rings.slice(i, i + 2).map(row => {
        const [hx, hy] = row[30 + side * count].p;
        return row.slice(start, start + count + 1).map(v => ({ ...v, a: [mode, hx, hy, side] as AnimVec4 }));
      });
      doors.push(patch(door, FUSE_WHITE, MAT_CABIN));
      parts.push(patch(door.map(row => row.map(v => ({ p: v.p }))), CASCADE_DARK, MAT_BAY).translate(0, 0.12, 0));
    }
  }
  return join(parts);
}

// The teeth share the last barrel ring. The alternating axial offset and
// radial pinch form a continuous scalloped lip without separate floating fins.
function chevron(stations: [number, number][], teeth: number, length: number, rgb: RGB, a: AnimVec4) {
  return patch(stations.map(([z, r], i) => Array.from({ length: teeth * 4 }, (_, k): SkinVertex => {
    const angle = k * Math.PI / (2 * teeth);
    const t = i === stations.length - 1 ? 1 - Math.abs((k % 4) - 2) * 0.5 : 0;
    const radius = r * (1 - 0.057 * t);
    return { p: [radius * Math.cos(angle), radius * Math.sin(angle), z + t * length], a };
  })), rgb, rgb === FUSE_WHITE ? MAT_PAINT : MAT_METAL, false, true);
}

function buildEngine(side: Hand) {
  const ex = side * ENGINE_X, ey = ENGINE_Y, ez = ENGINE_Z;
  const parts: THREE.BufferGeometry[] = [];
  const mount: AnimVec4 = [15, ex, 0, 0];
  const barrel = (stations: [number, number][], color: RGB, surf = MAT_METAL, count = 32) => {
    parts.push(buildSmoothLoftTube(stations, count, color, surf, mount));
  };
  barrel([[-1.86, 1.607], [-1.43, 1.672], [-0.83, 1.706], [-0.16, 1.696], [0.33, 1.65]], FUSE_WHITE, MAT_PAINT, 40);
  barrel([[-1.94, 1.41], [-2.095, 1.428], [-2.16, 1.48], [-2.136, 1.535],
    [-2.056, 1.57], [-1.86, 1.607]], INTAKE_METAL, MAT_METAL, 40);
  barrel([[-0.89, 1.355], [-1.53, 1.39], [-1.94, 1.41]], EXHAUST_DARK, MAT_METAL, 40);
  barrel([[0.24, 1.49], [1.45, 1.41], [1.78, 1.2]], CASCADE_DARK);
  // Louvres under the sleeve are exposed only during reverse thrust.
  for (const z of [0.42, 0.64, 0.86, 1.08]) {
    barrel([[z, 1.466], [z + 0.085, 1.51]], EXHAUST_DARK, MAT_METAL, 24);
  }
  for (let k = 0; k < 16; k++) {
    const vane = new THREE.PlaneGeometry(0.056, 0.99);
    vane.rotateX(Math.PI / 2).translate(0, 1.508, 0.79).rotateZ(k * Math.PI / 8);
    parts.push(tagGeo(vane, GEAR_STRUT, MAT_METAL, mount));
  }
  parts.push(chevron([[1.55, 1.18], [2.55, 1.045], [3.24, 0.84], [3.69, 0.76]], 10, 0.36, EXHAUST_DARK, mount));
  barrel([[3.36, 0.5], [3.96, 0.45], [4.49, 0.315], [4.94, 0.1], [4.99, 0.025]], INTAKE_METAL, MAT_METAL, 20);
  for (const [z, radius] of [[-0.83, 1.36], [1.78, 1.2], [3.45, 0.84]]) {
    const baffle = new THREE.CircleGeometry(radius, 24);
    if (z < 0) baffle.rotateY(Math.PI);
    baffle.translate(0, 0, z);
    parts.push(tagGeo(baffle, [0.014, 0.019, 0.03], MAT_RUBBER, mount));
  }
  const engine = join(parts).translate(ex, ey, ez);
  // Sweep the pylon aft into the lower skin. Keep the intake ahead of the wing.
  const pylon = patch([
    [0.56, -0.96, 5.25, 0.24], [1.25, -0.72, 5.89, 0.31],
    [1.53, -0.45, 6.18, 0.29], [1.64, 0.32, 6.3, 0.27],
    [1.71, 1.61, 6.35, 0.24], [1.74, 2.35, 6.4, 0.18],
  ].map(([y, lead, trail, width]) => Array.from({ length: 14 }, (_, k): SkinVertex => {
    const theta = k * Math.PI / 7;
    const u = (1 - Math.cos(theta)) / 2;
    return { p: [ex + width * Math.sin(theta) * (1.35 - u), ey + y, ez + lead + (trail - lead) * u] };
  })), WING_SILVER, MAT_PAINT, true, true);
  return join([engine, pylon]);
}

function buildStaticAirframe(fixed: THREE.BufferGeometry, doors: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const parts = [fixed, buildBody(doors)];
  const apu = buildSmoothLoftTube([[28.15, 0.31], [28.30, 0.258], [28.35, 0.205],
    [28.32, 0.167], [28.08, 0.16]], 20, EXHAUST_DARK, MAT_METAL);
  parts.push(apu.translate(0, 1.31, 0));
  const exhaust = new THREE.CircleGeometry(0.17, 16);
  parts.push(tagGeo(exhaust.translate(0, 1.31, 28.09), CASCADE_DARK, MAT_RUBBER));
  const dome = new THREE.SphereGeometry(1, 14, 6);
  dome.scale(0.59, 0.32, 1.94).translate(0, 3.00, 5.5);
  parts.push(tagGeo(dome, FUSE_WHITE));
  for (const z of [-10.5, 11.2]) {
    const blade = new THREE.CylinderGeometry(0.055, 0.19, 0.49, 8);
    blade.scale(0.32, 1, 1.65).rotateX(0.38).translate(0, 3.23, z);
    parts.push(tagGeo(blade, FUSE_WHITE));
  }
  for (const side of [-1, 1] as const) {
    parts.push(buildEngine(side));
    for (const x of [5.25, 8.82, 13.24, 19.58]) {
      const s = sampleWingSections(WING_STATIONS, x);
      const chord = s.zTrail - s.zLead;
      const hy = s.y + profile(CUT, 0, true) * s.thick;
      const hz = wingChordZ(s, CUT);
      const a: AnimVec4 = [8, hy, hz, chord * 0.092];
      // Forward end is fixed to the spar, aft end travels with the carriage.
      const rail = [false, true].map(moving => Array.from({ length: 8 }, (_, k): SkinVertex => {
        const angle = k * Math.PI / 4;
        const r = moving ? 0.055 : 0.08;
        return { p: [side * x + r * Math.cos(angle),
          hy - (moving ? 0.31 : 0.27) * s.thick + r * Math.sin(angle),
          hz + (moving ? 0.058 : -0.068) * chord], a: moving ? a : ANIM_AIRFRAME };
      }));
      parts.push(patch(rail, GEAR_STRUT, MAT_METAL, false, true));
      // The aft canoe rides on the same carriage as the flap, including droop.
      const canoe = patch([[0, 0.12], [0.042, 0.78], [0.11, 1], [0.21, 0.81], [0.30, 0.39], [0.357, 0.025]]
        .map(([u, r]) => Array.from({ length: 10 }, (_, k): SkinVertex => {
          const angle = k * Math.PI / 5;
          const size = 0.085 + s.thick * 0.10;
          return { p: [side * x + r * size * Math.cos(angle),
            hy - 0.215 * s.thick - size * 0.87 + size * r * Math.sin(angle) + u * 0.33 * s.thick,
            hz + u * chord], a };
        })), WING_SILVER, MAT_PAINT, false, true);
      parts.push(canoe);
    }
  }
  return join(parts);
}

function buildTurbofanRotor(): THREE.BufferGeometry {
  const spinner: [number, number][] = [[-0.80, 0.015], [-0.76, 0.115], [-0.62, 0.228],
    [-0.38, 0.328], [-0.12, 0.395], [0.12, 0.415]];
  const parts = [buildSmoothLoftTube(spinner, 24, FAN_BLADE, MAT_SPINNER, ANIM_RIGID)];
  for (let k = 0; k < 18; k++) {
    const rows = [0.35, 0.68, 0.99, 1.2, 1.35].map(r => {
      const t = r - 0.35;
      return [-0.5, 0, 0.5].map(v => {
        const theta = k * Math.PI / 9 + 0.38 * t * t - 0.105 * t + (0.285 + 0.073 * t) * v;
        const z = 0.08 * t - (0.21 + 0.055 * t) * v - 0.05 * (1 - 4 * v * v);
        return { p: [r * Math.cos(theta), r * Math.sin(theta), z] as Point, a: ANIM_RIGID };
      });
    });
    parts.push(patch(rows, FAN_BLADE, MAT_METAL));
  }
  return join(parts);
}

function buildReverserSleeve(): THREE.BufferGeometry {
  return chevron([[-0.82, 1.65], [-0.27, 1.61], [0.4, 1.529], [0.89, 1.408]], 10, 0.54, FUSE_WHITE, ANIM_RIGID);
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
  const upperStrut = new THREE.CylinderGeometry(0.152, 0.136, 1.32, 16);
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
  const upperStrut = new THREE.CylinderGeometry(0.21, 0.185, 1.35, 16);
  upperStrut.translate(0, -0.70, 0);
  parts.push(tagGeo(upperStrut, GEAR_STRUT, MAT_METAL, ANIM_RIGID));

  const brace = new THREE.CylinderGeometry(0.094, 0.094, 2.08, 10);
  brace.rotateZ(side * 0.68);
  brace.translate(side * -0.64, -0.80, 0);
  parts.push(tagGeo(brace, GEAR_STRUT, MAT_METAL, ANIM_RIGID));

  // Telescoping chrome oleo inner piston & torque scissor links
  const chromePiston = new THREE.CylinderGeometry(0.138, 0.138, 1.18, 16);
  chromePiston.translate(0, -1.54, 0);
  parts.push(tagGeo(chromePiston, CHROME_OLEO, MAT_METAL, animOleo));

  const collar = new THREE.CylinderGeometry(0.213, 0.198, 0.115, 16);
  parts.push(tagGeo(collar.translate(0, -1.34, 0), ALLOY_HUB, MAT_METAL, ANIM_RIGID));
  for (const link of [-1, 1]) {
    const scissor = new THREE.CylinderGeometry(0.057, 0.057, 0.37, 8);
    scissor.rotateX(-link * 0.706).translate(0, -1.65 + link * 0.137, 0.222);
    parts.push(tagGeo(scissor, GEAR_STRUT, MAT_METAL, animOleo));
  }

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

  // One vertex program for both passes keeps hinges, gear and flex in lockstep.
  const vertexShader = /* glsl */ `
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

      void rotateSection(inout vec2 p, inout vec2 n, vec2 hinge, float angle) {
        float c = cos(angle), s = sin(angle);
        mat2 rot = mat2(c, s, -s, c);
        if (angle == 0.0) return;
        p = hinge + rot * (p - hinge);
        n = rot * n;
      }

      void main() {
        vec3 pos = position;
        vec3 nrm = normal;
        float mode = floor(aAnim.x + 0.5);
        vLocal = position;
        if (mode == 4.0 || mode == 5.0) vLocal.yz -= aAnim.yz;
        vAnimMode = mode;

        if (mode > 1.5 && mode < 2.5) {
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
          // Keep the axisymmetric rubber silhouette stable at the contact patch.
          // Only the asymmetric alloy detail needs rotation.
          float spin = aSurf == 4.0 ? 0.0 : uTireSpin;
          float cs = cos(spin);
          float ss = sin(spin);
          float dy = pos.y - ay;
          float dz = pos.z - az;
          pos.y = ay + dy * cs + dz * ss;
          pos.z = az - dy * ss + dz * cs;
          nrm = vec3(nrm.x, nrm.y * cs + nrm.z * ss, -nrm.y * ss + nrm.z * cs);

          float cb = cos(uBogieTilt);
          float sb = sin(uBogieTilt);
          // Bogie tilt moves the axle centres. The wheels turn freely on their axles.
          pos.y += -az * sb + uGearSquat * aAnim.w;
          pos.z += az * (cb - 1.0);
        } else if (mode > 4.5 && mode < 5.5) {
          // Mode 5: Nose-gear spinning twin tires + oleo squat
          float ay = aAnim.y;
          float az = aAnim.z;
          float spin = aSurf == 4.0 ? 0.0 : uNoseTireSpin;
          float cs = cos(spin);
          float ss = sin(spin);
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
        } else if (mode == 8.0) {
          // Track travel starts immediately, before the flap nose rotates down.
          // Negative travel payload marks the shorter high-speed flaperon track.
          float f = uFlapDeploy;
          bool flaperon = aAnim.w < 0.0;
          float roll = flaperon ? -sign(pos.x) * uAileron * 0.20 : 0.0;
          float angle = f * (flaperon ? 0.33 : 0.52359878) + roll;
          float travel = abs(aAnim.w) * (f * (1.4 - 0.4 * f) + 0.54 * abs(roll));
          vec2 shift = vec2(-travel * (0.28 + 0.24 * f), travel);
          rotateSection(pos.yz, nrm.yz, aAnim.yz, angle);
          pos.yz += shift;
        } else if (mode == 9.0 || mode == 13.0 || mode == 14.0) {
          float tag = aAnim.w;
          float spAmt = tag < -1.5 ? uSpoilers.y : tag < 0.0 ? uSpoilers.x : tag > 1.5 ? uSpoilers.w : uSpoilers.z;
          // The bay and hardware contribute neither depth nor colour while closed.
          if (mode != 9.0 && spAmt < 0.015) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          float angle = -0.89011792 * spAmt * smoothstep(0.015, 0.02, spAmt);
          if (mode == 9.0 || (mode == 14.0 && aAnim.z != 0.0)) {
            rotateSection(pos.yz, nrm.yz, aAnim.yz, angle);
          }
        } else if (mode == 10.0 || mode == 11.0 || mode == 12.0) {
          float angle = mode == 10.0 ? -sign(aAnim.w) * uAileron * 0.36
            : mode == 11.0 ? -uElevator * 0.34 : uRudder * 0.38;
          if (mode == 12.0) rotateSection(pos.xz, nrm.xz, aAnim.yz, -angle);
          else rotateSection(pos.yz, nrm.yz, aAnim.yz, angle);
          pos.z += abs(aAnim.w * sin(angle)) * 0.23;
        } else if (mode == 15.0) {
          // The engine is rigid on the flexible pylon. Keep the fan and sleeve concentric.
          pos.y += wingFlexDisp(abs(aAnim.y), uWingFlex);
        }
        if (mode == 0.0 || mode == 6.0 || mode == 8.0 || mode == 9.0 || mode == 10.0 || mode == 13.0 || mode == 14.0) {
          float x = abs(pos.x);
          pos.y += wingFlexDisp(x, uWingFlex);
          // Inverse transpose of the local vertical shear.
          nrm.x -= wingFlexSlope(x, uWingFlex) * sign(pos.x) * nrm.y;
        }
        vec4 wp = modelMatrix * vec4(pos, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * nrm);
        vColor = aColor;
        vSurf = aSurf;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `;

  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env, ...uniforms },
    side: THREE.DoubleSide,
    vertexShader,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      uniform float uLandingGlow;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vSurf;
      varying vec3 vLocal;
      varying float vAnimMode;

      float coverage(float d, float aa) {
        return 1.0 - smoothstep(-aa, aa, d);
      }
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

        if (sf == 3.0) {
          // Work directly on the curved pressure shell, in metres. Rounded
          // distance fields keep the glazing and seals stable at chase distance.
          float z = vLocal.z, y = vLocal.y, x = abs(vLocal.x);
          float aa = clamp(0.55 * length(fwidth(vLocal)), 0.004, 0.19);
          float sweep = smoothstep(13.5, 23.0, z);
          float line = y + 0.04 - 1.83 * sweep * sweep;
          float stripe = smoothstep(-23.1, -18.5, z) * (1.0 - smoothstep(18.0, 23.0, z));
          col = mix(col, vec3(0.255, 0.297, 0.353), 1.0 - smoothstep(-1.16, -1.05, y - 1.48 * sweep));
          col = mix(col, vec3(0.392, 0.425, 0.467), 1.0 - smoothstep(-26.99, -26.93, z));
          col = mix(col, vec3(0.018, 0.055, 0.136), stripe * coverage(abs(line) - 0.073, aa));
          col = mix(col, vec3(0.028, 0.316, 0.386), stripe * coverage(abs(line + 0.13) - 0.027, aa));
          float glass = 0.0;
          if (z < -21.5 && y > 0.2) {
            float s = x + 0.56 * max(0.0, z + 25.7);
            float top = 1.74 - 0.048 * s - 0.16 * max(0.0, s - 2.45);
            float sill = 0.88 - 0.08 * s + 0.21 * max(0.0, s - 2.4);
            float pane = max(max(y - top, sill - y), max(s - 3.63 + 0.50 * (y - 1.1), z + 22.64));
            float post = min(x - 0.047, abs(s - 1.68 + 0.26 * (y - 1.1)) - 0.048);
            float frame = max(pane, -post);
            glass = coverage(frame, aa);
            col = mix(col, vec3(0.23, 0.28, 0.34), coverage(frame - 0.036, aa));
            col = mix(col, vec3(0.014, 0.032, 0.058), glass);
            emit = vec3(0.95, 0.72, 0.44) * glass * uCity * 0.085;
          } else if (z > -21.5 && z < 18.9 && x > 1.5) {
            float doorZ = min(min(abs(z + 20.32), abs(z + 8.92)), min(abs(z - 7.52), abs(z - 17.76)));
            float doorY = y - 0.55;
            vec2 q = abs(vec2(doorZ, doorY)) - vec2(0.32, 0.82);
            float door = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.155;
            col = mix(col, vec3(0.13, 0.17, 0.22), coverage(abs(door) - 0.018, aa));
            float handle = max(abs(doorZ - 0.21) - 0.095, abs(doorY + 0.18) - 0.026);
            col = mix(col, vec3(0.17, 0.22, 0.28), coverage(handle, aa));
            float cell = (z + 19.32) / 0.65;
            float winX = (fract(cell + 0.5) - 0.5) * 0.65;
            float winY = y - 0.705;
            float oval = length(vec2(winX, max(0.0, abs(winY) - 0.083))) - 0.154;
            // Suppress entire cells beside an exit instead of clipping half a window.
            float center = z - winX;
            float clearance = min(min(abs(center + 20.32), abs(center + 8.92)),
              min(abs(center - 7.52), abs(center - 17.76)));
            float d = clearance > 0.75 && center >= -19.33 && center < 17.02 ? oval : 1.0;
            d = min(d, length(vec2(doorZ, doorY - 0.32)) - 0.108);
            glass = coverage(d, aa);
            col = mix(col, vec3(0.26, 0.31, 0.36), coverage(d - 0.03, aa));
            col = mix(col, vec3(0.026, 0.048, 0.078), glass);
            float litChance = hash12(vec2(floor(cell + 0.5), sign(vLocal.x)));
            emit = mix(vec3(0.04, 0.09, 0.16), vec3(1.0, 0.81, 0.52), litChance)
              * uCity * glass * 0.52;
          }
          vec3 lit = shade(col, n, vWorld, 1.0);
          lit += skyRefl * (0.03 + 0.12 * fres + glass * (0.07 + 0.35 * fres));
          lit += uSunLight * (pow(ndh, 28.0) * 0.052 + pow(ndh, 118.0) * (0.16 + 0.56 * glass));
          float spill = 1.0 - smoothstep(0.5, 4.5, length(vLocal - vec3(0.0, -2.0, -22.2)));
          emit += vec3(1.0, 0.95, 0.82) * spill * uLandingGlow * uCity * 0.34;
          gl_FragColor = vec4(applyHaze(min(lit, vec3(1.04)), emit, vWorld), 1.0);
          return;
        }

        if (sf == 8.0 || (abs(vAnimMode - 9.0) < 0.5 && !gl_FrontFacing)) {
          vec3 lit = shade(col * (sf == 8.0 ? 0.92 : 0.46), n, vWorld, 1.0);
          gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
          return;
        }
        if (sf == 9.0) {
          float spiral = atan(vLocal.y, vLocal.x) + length(vLocal.xy) * 19.0;
          float ink = coverage(0.94 - cos(spiral), max(fwidth(spiral) * 0.15, 0.012));
          col = mix(col, vec3(0.71, 0.73, 0.75), ink);
          sf = 1.0;
        }
        if (sf == 7.0) {
          float y = vLocal.y;
          float ribbon = vLocal.z - 21.9 - y * 0.325 - 0.017 * y * y;
          float aa = max(fwidth(ribbon) * 0.55, 0.008);
          col = mix(col, vec3(0.03, 0.31, 0.39), coverage(abs(ribbon) - 0.19, aa));
          col = mix(col, vec3(0.37, 0.49, 0.54), coverage(abs(ribbon + 0.34) - 0.055, aa));
          sf = 0.0;
        }
        if (sf == 6.0) {
          float x = abs(vLocal.x);
          float rib = abs(fract(x / 2.05) - 0.5) * 2.05;
          float edge = vLocal.z + 6.98 - x * 0.483;
          float walk = max(abs(edge) - 0.018, x - 10.1);
          float aa = clamp(length(fwidth(vLocal)) * 0.55, 0.005, 0.3);
          col *= 1.0 - 0.08 * coverage(rib - 0.009, aa) - 0.26 * coverage(walk, aa);
          sf = 0.0;
        }
        if (sf == 0.0) {
          // Wing-root fillet AO & under-wing pylon/nacelle ambient occlusion (strict edge0 < edge1 smoothstep)
          float rootProx = (1.0 - smoothstep(2.5, 5.8, abs(vLocal.x)))
            * smoothstep(-9.0, -5.5, vLocal.z) * (1.0 - smoothstep(4.2, 7.2, vLocal.z))
            * (1.0 - smoothstep(-1.6, 1.2, vLocal.y));
          float nacProx = (1.0 - smoothstep(1.1, 3.2, abs(abs(vLocal.x) - 9.8)))
            * smoothstep(-7.5, -4.2, vLocal.z) * (1.0 - smoothstep(-0.2, 2.6, vLocal.z))
            * (1.0 - smoothstep(-1.8, -0.2, vLocal.y));
          float hemiAO = 0.86 + 0.14 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
          float jointAO = (1.0 - 0.18 * rootProx) * (1.0 - 0.16 * nacProx);
          col *= hemiAO * jointAO;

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
          if (abs(vAnimMode - 4.5) < 1.0 && abs(vLocal.x) < 1.0) {
            vec2 hub = vLocal.yz / (vAnimMode < 4.5 ? 0.27 : 0.21);
            float r = length(hub);
            float arc = atan(hub.y, hub.x + 0.00001) * 8.0;
            float recess = length(vec2(r - 0.694, sin(0.5 * arc) * 0.45));
            col *= 1.0 - 0.72 * coverage(recess - 0.128, clamp(fwidth(r), 0.01, 0.3));
          }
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

  const depthMat = new THREE.ShaderMaterial({
    uniforms: { ...uniforms },
    side: THREE.DoubleSide,
    vertexShader,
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
 * Build the lazy-loaded player Boeing 787-8 Dreamliner rig (under 20k triangles, 16 batches):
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
  const controls = buildLiftingSurfaces();
  const airframeGeo = buildStaticAirframe(controls.fixed, controls.doors);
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
    const ex = side * ENGINE_X, ey = ENGINE_Y, ez = ENGINE_Z;
    const fan = new THREE.Mesh(fanGeo, mat);
    fan.name = `airliner-fan-${tag}`;
    fan.position.set(ex, ey, ez - 1.06);
    fan.frustumCulled = false;
    planeRoot.add(fan);
    fans.push({ mesh: fan, side, baseX: ex, baseY: ey, baseZ: ez - 1.06 });

    const rev = new THREE.Mesh(revGeo, mat);
    rev.name = `airliner-reverser-${tag}`;
    rev.position.set(ex, ey, ez + 1.15);
    rev.frustumCulled = false;
    rev.userData.depthMaterial = depthMat;
    rev.layers.enable(SHADOW_LAYER);
    planeRoot.add(rev);
    reversers.push({ mesh: rev, side, baseX: ex, baseY: ey, baseZ: ez + 1.15 });
  }

  // 3. Swept tapered flexing Fowler flaps, 6-panel segmented spoilers, ailerons & tail controls (4 draw calls, shadow-synced)
  const { flaps: flapsGeo, spoilers: spoilersGeo, ailerons: aileronsGeo, tail: tailCtrlGeo } = controls;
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
  tailCtrlMesh.userData.depthMaterial = depthMat;
  tailCtrlMesh.layers.enable(SHADOW_LAYER);
  planeRoot.add(tailCtrlMesh);

  // 5. Retractable tricycle landing gear + bay doors + telescoping chrome oleos + tilting bogies + spinning tires (4 draw calls)
  const gearDoorsGeo = join(controls.doors);
  geometries.push(gearDoorsGeo);
  const gearDoorsMesh = new THREE.Mesh(gearDoorsGeo, mat);
  gearDoorsMesh.name = 'airliner-gear-doors';
  gearDoorsMesh.frustumCulled = false;
  gearDoorsMesh.userData.depthMaterial = depthMat;
  gearDoorsMesh.layers.enable(SHADOW_LAYER);
  planeRoot.add(gearDoorsMesh);

  const noseGearPivot = new THREE.Group();
  noseGearPivot.position.set(0, -2.02, -21.2);
  const noseGearGeo = buildNoseGearGeometry();
  geometries.push(noseGearGeo);
  const noseGearMesh = new THREE.Mesh(noseGearGeo, mat);
  noseGearMesh.name = 'airliner-nose-gear';
  noseGearMesh.frustumCulled = false;
  noseGearMesh.userData.depthMaterial = depthMat;
  noseGearMesh.layers.enable(SHADOW_LAYER);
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
    mgMesh.userData.depthMaterial = depthMat;
    mgMesh.layers.enable(SHADOW_LAYER);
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

  // Twin-engine high-altitude volumetric contrails (1 combined draw call; visible=false when grounded/low-altitude)
  const contrails = createAirlinerContrailRig(env);
  root.add(contrails.mesh);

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
    [-30.05, 3.30, 10.2, true],  // 2: Port strobe (flex-synced)
    [30.05, 3.30, 10.2, true],   // 3: Starboard strobe (flex-synced)
    [0, 3.25, -2.0, false],     // 4: Top red beacon
    [0, -3.36, 2.5, false],     // 5: Belly red beacon
    [0, -3.1, -21.8, false],    // 6: Nose gear landing light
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
        contrails.reset();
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
      const q = (state as AirlinerFlightState & { quat?: readonly [number, number, number, number] }).quat;
      const hasQuat = q?.length === 4 && Number.isFinite(q[0]) && Number.isFinite(q[1])
        && Number.isFinite(q[2]) && Number.isFinite(q[3]);
      if (hasQuat) planeRoot.quaternion.set(q[0], q[1], q[2], q[3]).normalize();
      else planeRoot.rotation.set(state.pitchDeg * RAD, -state.yawDeg * RAD, -state.bankDeg * RAD);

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
      bogieTiltRad = onGround ? 0 : bogieTiltRad + (targetBogieTilt - bogieTiltRad) * (1 - Math.exp(-4.5 * dt));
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
      const engFlexY = wingFlexDisp(ENGINE_X, flex);
      const engFlexSlope = wingFlexSlope(ENGINE_X, flex);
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
      if (isCockpit && hasQuat) {
        cockpitGroup.position.set(0, 2.35, -24.2).applyQuaternion(planeRoot.quaternion);
        cockpitGroup.quaternion.copy(planeRoot.quaternion);
      } else if (isCockpit) {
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
                side * ENGINE_X,
                ENGINE_Y + engFlexY - 0.25,
                ENGINE_Z + 1.05,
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

      // Twin-engine GEnx contrails at cruise AGL / cruise warp (1 draw call; hidden at low AGL / on ground / reducedMotion)
      if (reducedMotion) {
        contrails.reset();
      } else {
        const aglM = Number.isFinite(state.wheelAgl) ? Math.min(state.y, state.wheelAgl) : state.y;
        const contrailStr = computeAirlinerContrailStrength(
          aglM,
          state.speed,
          state.phase,
          Boolean(state.cruiseWarp),
          false,
        );
        contrails.update(
          state.x,
          state.y,
          state.z,
          planeRoot.matrix,
          ENGINE_X,
          ENGINE_Y + engFlexY,
          ENGINE_Z,
          contrailStr,
          dt,
          sx,
          sy,
        );
      }
    },
    dispose() {
      for (const g of geometries) g.dispose();
      mat.dispose();
      depthMat.dispose();
      lightMat.dispose();
      smokeMat.dispose();
      contrails.dispose();
    },
  };
}
