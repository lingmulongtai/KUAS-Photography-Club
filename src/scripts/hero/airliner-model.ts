import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CLOUD_SHADOW_GLSL, ENV_GLSL, WEATHER_SCALE, type Env } from './env';
import { M_PER_DEG_LAT, M_PER_DEG_LON, fromLocal } from './geo';
import { KANSAI_BLEND_BAND_M, KANSAI_CORE_BOX, distOutsideBox, tileMetresPerDegree } from './render-origin';
import { SHADOW_LAYER } from './shadow';
import type { AirlinerFlightState } from './airliner-flight';
import { computeAirlinerContrailStrength, createAirlinerContrailRig } from './airliner-contrail';
import { drawCockpitAtlas, extractCockpitDisplaySnapshot } from './cockpit-displays';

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

// KPC / Boeing 787-8 "Concept 02: Triton Teal" palette (calibrated to ENV_GLSL linear HDR)
const FUSE_WHITE: RGB = [0.64, 0.67, 0.71];
const WING_SILVER: RGB = [0.54, 0.58, 0.63];
const LIVERY_NAVY: RGB = [0.011, 0.037, 0.047]; // #1B363D Deep Teal-Navy (linear)
const INTAKE_METAL: RGB = [0.64, 0.68, 0.74];
const CHROME_OLEO: RGB = [0.76, 0.80, 0.86];
const ALLOY_HUB: RGB = [0.56, 0.60, 0.65];
const FAN_BLADE: RGB = [0.085, 0.098, 0.125];
const CASCADE_DARK: RGB = [0.075, 0.084, 0.100];
const EXHAUST_DARK: RGB = [0.24, 0.27, 0.32];
const GEAR_STRUT: RGB = [0.50, 0.54, 0.58];
const TIRE_RUBBER: RGB = [0.032, 0.036, 0.042];
const SPOILER_DARK: RGB = [0.12, 0.14, 0.17];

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
const MAT_NACELLE = 10;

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

    // Recess the spar deeply behind the skin lips. On flap spans, extend the fixed upper
    // trailing-edge shroud to u=0.785 and start the flap upper skin at u=0.785 with its
    // rounded nose tucked beneath the shroud -> zero Z-fighting at f=0 AND zero intersection at f=0..1!
    const SHROUD_END = 0.785;
    const nose = (s: WingSection, inset: number): Point =>
      orient(s.x, s.y + s.thick * profile(CUT, 0, wing), wingChordZ(s, CUT) - s.thick * inset);
    const sparColor: RGB = wing ? [0.13, 0.15, 0.19] : [0.23, 0.27, 0.32];
    fixed.push(patch(sections.map(({ s }) => [
      { p: point(s, CUT, 1) }, { p: nose(s, wing ? 0.50 : 0.19) }, { p: point(s, CUT, -1) },
    ]), sparColor, MAT_PAINT, hand < 0));

    if (wing) {
      for (const [sLo, sHi] of [[3.595, 9.4], [11.505, 21.14]] as const) {
        const shroudRows = sections
          .filter(({ s }) => s.x >= sLo && s.x <= sHi)
          .map(({ vertex }) => [vertex(CUT, 1), vertex(SHROUD_END, 1)]);
        fixed.push(patch(shroudRows, color, material, hand < 0));
      }
    }

    const run = (start: number, end: number, mode: number, target: THREE.BufferGeometry[], flaperon = false) => {
      const isMainFlap = wing && mode === 8 && !flaperon;
      const noseInset = mode === 8 ? (flaperon ? 0.22 : 0.36) : 0.095;
      const topUs = isMainFlap ? [SHROUD_END, 0.84, 0.91, 0.97, 1] : aft;
      const flapUpperShoulder = (s: WingSection): Point => orient(
        s.x,
        s.y + s.thick * (profile(CUT, 1, true) - 0.22),
        wingChordZ(s, CUT) - s.thick * (noseInset * 0.42),
      );
      const rows = sections.filter(({ s }) => s.x >= start && s.x <= end).map(({ s, vertex }) => {
        const chord = s.zTrail - s.zLead;
        const a: AnimVec4 = mode === 0 ? ANIM_AIRFRAME : [
          mode, s.y + s.thick * profile(CUT, 0, wing), wingChordZ(s, CUT),
          mode === 8 ? chord * (flaperon ? -0.014 : 0.056) : side * s.thick,
        ];
        return { s, a, top: topUs.map(u => vertex(u, 1, a)), bottom: aft.map(u => vertex(u, -1, a)) };
      });
      target.push(patch(rows.map(r => r.top), color, material, hand < 0));
      target.push(patch(rows.map(r => r.bottom), color, material, hand > 0));
      target.push(patch(rows.map(({ s, a }) => {
        const pTop = isMainFlap ? point(s, SHROUD_END, 1) : point(s, CUT, 1);
        const pBot = point(s, CUT, -1);
        const pFore = nose(s, noseInset);
        if (isMainFlap) {
          return [{ p: pTop, a }, { p: flapUpperShoulder(s), a }, { p: pFore, a }, { p: pBot, a }];
        }
        return [{ p: pTop, a }, { p: pFore, a }, { p: pBot, a }];
      }), WING_SILVER, MAT_PAINT, hand > 0));
      for (const k of [0, rows.length - 1]) {
        const { s, a, top, bottom } = rows[k];
        const endPoint = top[top.length - 1].p;
        const fore = nose(s, noseInset);
        const ribTop = isMainFlap
          ? [{ p: fore, a }, { p: flapUpperShoulder(s), a }, ...top.map(v => ({ p: v.p, a }))]
          : [{ p: fore, a }, ...top.map(v => ({ p: v.p, a }))];
        const ribBot = isMainFlap
          ? [{ p: fore, a }, { p: bottom[0].p, a }, ...bottom.slice(1).map(v => ({ p: v.p, a })), { p: endPoint, a }]
          : [{ p: fore, a }, ...bottom.map(v => ({ p: v.p, a }))];
        if (!isMainFlap) ribBot[aft.length].p = endPoint;
        target.push(patch([ribTop, ribBot], WING_SILVER, MAT_PAINT, (k === 0) !== (hand > 0)));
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
  const segs = 12;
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
  const hub = new THREE.CylinderGeometry(rInner * 1.02, rInner * 1.02, width * 0.86, 8);
  hub.rotateZ(Math.PI / 2);
  hub.translate(cx, cy, cz);
  parts.push(tagGeo(hub, ALLOY_HUB, MAT_METAL, anim));

  const bearing = new THREE.CylinderGeometry(rInner * 0.42, rInner * 0.42, width * 0.99, 6);
  bearing.rotateZ(Math.PI / 2).translate(cx, cy, cz);
  parts.push(tagGeo(bearing, GEAR_STRUT, MAT_METAL, anim));

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

// Build the authentic Boeing 787-8 asymmetric sleek ogive nose, double-bubble pressure barrel,
// Kármán wing-to-body belly fairing, and horizontally-chiseled APU tailcone in one continuous loft.
function buildBody(doors: THREE.BufferGeometry[]) {
  // [z, halfWidthX, crownY, chinY] — exact 787-8 proportions (56.8 m length, low-tip streamlined nose)
  const stations: readonly [number, number, number, number][] = [
    [-28.65, 0.00, -0.96, -0.96], // Sleek low-slung Boeing 787-8 radome tip
    [-28.56, 0.36, -0.56, -1.26],
    [-28.34, 0.72, -0.15, -1.56],
    [-27.96, 1.09,  0.25, -1.86],
    [-27.42, 1.44,  0.60, -2.14],
    [-26.75, 1.76,  0.90, -2.38], // Radome weather-radar bulkhead seam
    [-26.05, 2.02,  1.18, -2.54], // Windshield sill base (continuous swept curve, zero forehead bump)
    [-25.25, 2.26,  1.68, -2.68], // Mid 4-pane panoramic windshield
    [-24.35, 2.49,  2.16, -2.79], // Upper windshield brow blending smoothly into crown
    [-23.35, 2.68,  2.54, -2.87], // Cockpit side window aft shoulder
    [-22.32, 2.80,  2.79, -2.92], // Nose wheel-well forward bulkhead
    [-20.10, 2.88,  2.96, -2.95], // Nose wheel-well aft bulkhead
    [-18.10, 2.89,  3.00, -2.95], // Full 787-8 double-bubble cross-section (5.78m x 5.95m)
    [-12.00, 2.89,  3.00, -2.95],
    [-10.00, 2.89,  3.00, -2.95],
    [-8.40,  2.89,  3.00, -2.95],
    [-6.50,  2.89,  3.00, -2.95],
    [-4.80,  2.89,  3.00, -2.95],
    [-2.10,  2.89,  3.00, -2.95],
    [0.30,   2.89,  3.00, -2.95],
    [2.90,   2.89,  3.00, -2.95],
    [4.00,   2.89,  3.00, -2.95],
    [5.70,   2.89,  3.00, -2.95],
    [7.50,   2.89,  3.00, -2.95],
    [9.70,   2.88,  2.99, -2.94],
    [12.60,  2.82,  2.96, -2.80],
    [15.40,  2.68,  2.90, -2.54],
    [18.10,  2.44,  2.80, -2.06],
    [20.90,  2.04,  2.66, -1.36],
    [23.40,  1.54,  2.44, -0.60],
    [25.45,  1.04,  2.14,  0.10],
    [27.00,  0.62,  1.82,  0.62],
    [27.80,  0.38,  1.62,  0.96],
    [28.15,  0.26,  1.50,  1.12], // Sleek chiseled 787 APU tailcone exit
  ];
  const tip: Point = [0, -0.96, -28.65];
  const RAD_SEGS = 36;
  const BOT_IDX = 27; // 3/4 of 36 -> exact bottom-center keel (-Y)
  const rings = stations.map(([z, rx, yTop, yBot]) => Array.from({ length: RAD_SEGS }, (_, k): SkinVertex => {
    if (rx === 0) return { p: tip, n: [0, 0, -1] };
    const a = (k * Math.PI * 2) / RAD_SEGS, c = Math.cos(a), h = Math.sin(a);
    const yMid = (yTop + yBot) * 0.5;
    const ry = (yTop - yBot) * 0.5;
    // Sculpted Kármán wing-to-body belly fairing wrapping cleanly around wing root leading & trailing edges
    const belly = smooth01(z, -11.4, -5.2) * (1 - smooth01(z, 3.8, 10.6));
    const cheek = Math.exp(-((h + 0.47) ** 2) / 0.068);
    // Subtle authentic double-bubble broadening in the passenger cabin & smooth cockpit cheek taper
    const bubble = smooth01(z, -24.0, -19.0) * (1 - smooth01(z, 16.0, 24.0));
    // Subtle slight windshield cheek flattening on forward cockpit panes (characteristic of curved 787 glazing)
    const cockZone = smooth01(z, -26.3, -25.4) * (1 - smooth01(z, -23.8, -22.5)) * smooth01(h, 0.05, 0.72);
    const xScale = rx * (1 + 0.022 * h * bubble - 0.028 * cockZone * (1 - c * c))
      + belly * (1.16 * cheek + 0.46 * smooth01(-h, 0.36, 0.90));
    const yOff = h * (ry + 0.24 * belly * smooth01(-h, 0.46, 1)) - 0.045 * cockZone * (1 - absSin(a));
    return { p: [c * xScale, yMid + yOff, z] };
  }));
  function absSin(a: number) { return Math.abs(Math.sin(a)); }
  // Cut the actual belly gear bay panels out of the loft (scale-accurate slim nose doors & wide main bay doors)
  const wells = [
    { i: stations.findIndex(([z]) => z === -22.32), count: 1, mode: 6 },
    { i: stations.findIndex(([z]) => z === 0.30), count: 3, mode: 7 },
  ];
  const shell = patch(rings, FUSE_WHITE, MAT_CABIN, false, true, (i, k) =>
    wells.some(w => w.i === i && k >= BOT_IDX - w.count && k < BOT_IDX + w.count));
  const parts = [shell];
  for (const { i, count, mode } of wells) {
    for (const side of [-1, 1] as const) {
      const start = side < 0 ? BOT_IDX - count : BOT_IDX;
      const door = rings.slice(i, i + 2).map(row => {
        const [hx, hy] = row[BOT_IDX + side * count].p;
        return row.slice(start, start + count + 1).map(v => ({ ...v, a: [mode, hx, hy, side] as AnimVec4 }));
      });
      doors.push(patch(door, FUSE_WHITE, MAT_CABIN));
      parts.push(patch(door.map(row => row.map(v => ({ p: v.p }))), CASCADE_DARK, MAT_BAY).translate(0, 0.12, 0));
    }
  }
  return join(parts);
}

// Smoothly scalloped GEnx acoustic chevrons (cosine-bell profile instead of harsh jagged triangles).
function chevron(
  stations: [number, number][],
  teeth: number,
  length: number,
  rgb: RGB,
  a: AnimVec4,
  surf = MAT_METAL,
) {
  return patch(stations.map(([z, r], i) => Array.from({ length: teeth * 4 }, (_, k): SkinVertex => {
    const angle = k * Math.PI / (2 * teeth);
    const wave = 0.5 - 0.5 * Math.cos((k % 4) * Math.PI * 0.5);
    const t = i === stations.length - 1 ? wave : i === stations.length - 2 ? wave * 0.14 : 0;
    const radius = r * (1 - 0.025 * t);
    return { p: [radius * Math.cos(angle), radius * Math.sin(angle), z + t * length], a };
  })), rgb, surf, false, true);
}

function buildEngine(side: Hand) {
  const ex = side * ENGINE_X, ey = ENGINE_Y, ez = ENGINE_Z;
  const parts: THREE.BufferGeometry[] = [];
  const mount: AnimVec4 = [15, ex, 0, 0];
  const barrel = (stations: [number, number][], color: RGB, surf = MAT_METAL, count = 32) => {
    parts.push(buildSmoothLoftTube(stations, count, color, surf, mount));
  };
  // KPC Triton Teal GEnx-1B fan cowling (#1B363D Deep Teal-Navy with diagonal #64BEC6 slash in MAT_NACELLE)
  barrel([[-1.82, 1.612], [-1.43, 1.674], [-0.83, 1.708], [-0.16, 1.698], [0.33, 1.652]], LIVERY_NAVY, MAT_NACELLE, 40);
  // Gleaming polished-chrome rounded intake lip
  barrel([[-1.94, 1.41], [-2.10, 1.43], [-2.165, 1.482], [-2.14, 1.54],
    [-2.055, 1.576], [-1.82, 1.612]], INTAKE_METAL, MAT_METAL, 40);
  // Dark acoustic liner throat leading into spinning 18-blade fan
  barrel([[-0.92, 1.355], [-1.53, 1.39], [-1.94, 1.41]], [0.09, 0.10, 0.13], MAT_METAL, 24);
  // Satin gunmetal-titanium inner bypass exhaust duct extending past chevron root (eliminates dark sawtooth voids)
  barrel([[0.24, 1.49], [1.45, 1.40], [2.12, 1.24]], [0.28, 0.31, 0.36], MAT_METAL, 24);
  // Cascade thrust-reverser louvres revealed when reverser sleeve translates aft
  for (const z of [0.42, 0.64, 0.86, 1.08]) {
    barrel([[z, 1.466], [z + 0.085, 1.51]], CASCADE_DARK, MAT_METAL, 16);
  }
  for (let k = 0; k < 12; k++) {
    const vane = new THREE.PlaneGeometry(0.056, 0.99);
    vane.rotateX(Math.PI / 2).translate(0, 1.508, 0.79).rotateZ((k * Math.PI * 2) / 12);
    parts.push(tagGeo(vane, GEAR_STRUT, MAT_METAL, mount));
  }
  // Sleek titanium primary exhaust core nozzle with shallow 10-petal acoustic chevrons + metallic exhaust plug
  parts.push(chevron([[1.62, 1.20], [2.58, 1.045], [3.26, 0.84], [3.70, 0.76]], 10, 0.18, EXHAUST_DARK, mount, MAT_METAL));
  barrel([[3.36, 0.50], [3.96, 0.45], [4.49, 0.315], [4.94, 0.10], [4.99, 0.025]], [0.44, 0.48, 0.54], MAT_METAL, 16);
  for (const [z, radius] of [[-0.86, 1.36], [2.05, 1.23], [3.45, 0.78]]) {
    const baffle = new THREE.CircleGeometry(radius, 12);
    if (z < 0) baffle.rotateY(Math.PI);
    baffle.translate(0, 0, z);
    parts.push(tagGeo(baffle, [0.018, 0.022, 0.032], MAT_RUBBER, mount));
  }
  const engine = join(parts).translate(ex, ey, ez);
  // Sweep the sculpted pylon fairing smoothly aft into the wing underside
  const pylon = patch([
    [0.56, -0.96, 5.25, 0.25], [1.25, -0.74, 5.95, 0.34],
    [1.53, -0.48, 6.26, 0.33], [1.64, 0.28, 6.42, 0.32],
    [1.71, 1.58, 6.48, 0.29], [1.74, 2.38, 6.52, 0.22],
  ].map(([y, lead, trail, width]) => Array.from({ length: 14 }, (_, k): SkinVertex => {
    const theta = k * Math.PI / 7;
    const u = (1 - Math.cos(theta)) / 2;
    return { p: [ex + width * Math.sin(theta) * (1.35 - u), ey + y, ez + lead + (trail - lead) * u] };
  })), WING_SILVER, MAT_PAINT, true, true);
  return join([engine, pylon]);
}

function buildStaticAirframe(fixed: THREE.BufferGeometry, doors: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const parts = [fixed, buildBody(doors)];
  const apu = buildSmoothLoftTube([[28.15, 0.255], [28.32, 0.215], [28.38, 0.175],
    [28.34, 0.145], [28.08, 0.14]], 18, EXHAUST_DARK, MAT_METAL);
  parts.push(apu.translate(0, 1.31, 0));
  const exhaust = new THREE.CircleGeometry(0.145, 14);
  parts.push(tagGeo(exhaust.translate(0, 1.31, 28.09), CASCADE_DARK, MAT_RUBBER));
  // Dorsal Ka-band SATCOM radome & VHF blade antennas
  const dome = new THREE.SphereGeometry(1, 14, 6);
  dome.scale(0.58, 0.30, 1.94).translate(0, 3.04, 5.5);
  parts.push(tagGeo(dome, FUSE_WHITE));
  for (const z of [-10.5, 11.2]) {
    const blade = new THREE.CylinderGeometry(0.055, 0.19, 0.49, 8);
    blade.scale(0.32, 1, 1.65).rotateX(0.38).translate(0, 3.26, z);
    parts.push(tagGeo(blade, FUSE_WHITE));
  }
  // Subtle red dorsal & ventral anti-collision beacon domes (mounted outside fuselage & belly fairing skins) + nose pitot probes
  for (const [by, bz] of [[3.08, -2.0], [-3.19, 2.5]] as const) {
    const beacon = new THREE.SphereGeometry(0.14, 8, 5);
    beacon.scale(0.85, 0.65, 1.45).translate(0, by, bz);
    parts.push(tagGeo(beacon, [0.68, 0.06, 0.05], MAT_PAINT));
  }
  for (const side of [-1, 1] as const) {
    const pitot = new THREE.BoxGeometry(0.18, 0.035, 0.28);
    pitot.translate(side * 2.26, -0.58, -25.1);
    parts.push(tagGeo(pitot, INTAKE_METAL, MAT_METAL));
  }
  for (const side of [-1, 1] as const) {
    parts.push(buildEngine(side));
    for (const x of [5.25, 8.82, 13.24, 19.58]) {
      const s = sampleWingSections(WING_STATIONS, x);
      const chord = s.zTrail - s.zLead;
      const hy = s.y + profile(CUT, 0, true) * s.thick;
      const hz = wingChordZ(s, CUT);
      const a: AnimVec4 = [8, hy, hz, chord * 0.056];
      const size = 0.082 + s.thick * 0.095;
      const yLower = s.y + profile(CUT, -1, true) * s.thick;
      // Forward fixed canoe stops cleanly at the rear spar (u <= 0.01) so it NEVER pierces deployed flaps.
      const fixedCanoe = patch([[-0.22, 0.04], [-0.14, 0.66], [-0.06, 0.98], [0.005, 0.92], [0.015, 0.36]]
        .map(([u, r]) => Array.from({ length: 8 }, (_, k): SkinVertex => {
          const angle = k * Math.PI / 4;
          return { p: [side * x + r * size * Math.cos(angle),
            yLower - size * 0.72 + size * r * Math.sin(angle),
            hz + u * chord], a: ANIM_AIRFRAME };
        })), WING_SILVER, MAT_PAINT, false, true);
      parts.push(fixedCanoe);
      // Mechanical flap-track rail bridging the fixed spar housing cleanly to the moving flap carriage
      const rail = [false, true].map(moving => Array.from({ length: 6 }, (_, k): SkinVertex => {
        const angle = k * Math.PI / 3;
        const r = moving ? 0.048 : 0.068;
        return { p: [side * x + r * Math.cos(angle),
          yLower - size * 0.68 + r * Math.sin(angle),
          hz + (moving ? 0.05 : -0.05) * chord], a: moving ? a : ANIM_AIRFRAME };
      }));
      parts.push(patch(rail, GEAR_STRUT, MAT_METAL, false, true));
      // Aft hinged canoe rides smoothly beneath the flap underside (zero clipping at f=0, 0.5, 1.0)
      const aftCanoe = patch([[0.01, 0.34], [0.07, 0.84], [0.16, 0.70], [0.26, 0.34], [0.33, 0.025]]
        .map(([u, r]) => Array.from({ length: 8 }, (_, k): SkinVertex => {
          const angle = k * Math.PI / 4;
          return { p: [side * x + r * size * Math.cos(angle),
            yLower - size * 0.72 + size * r * Math.sin(angle) + u * 0.32 * s.thick,
            hz + u * chord], a };
        })), WING_SILVER, MAT_PAINT, false, true);
      parts.push(aftCanoe);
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
  // Sleek 14-petal scalloped GEnx-1B bypass chevrons (0.22 m length, #1B363D Deep Teal-Navy)
  return chevron([[-0.82, 1.652], [-0.27, 1.618], [0.40, 1.538], [0.92, 1.42]], 14, 0.22, LIVERY_NAVY, ANIM_RIGID, MAT_NACELLE);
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

    // Twin recessed carbon-ceramic multi-disc brake packs inside the main wheels
    for (const wSide of [-1, 1] as const) {
      const brakePack = new THREE.CylinderGeometry(0.28, 0.28, 0.18, 8);
      brakePack.rotateZ(Math.PI / 2);
      brakePack.translate(wSide * 0.30, bogieTrunnionY, axZ);
      parts.push(tagGeo(brakePack, [0.16, 0.18, 0.21], MAT_METAL, animBogie));
    }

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
 * 3D Boeing 787-8 Flight Deck interior frame (glareshield, MCP coaming, wide display bezels,
 * twin parked windshield wipers, angled A-pillars, overhead eyebrow, center pedestal hint &
 * left-pillar KPC EFB tablet mount). Positioned at z = -1.72..-1.96 relative to cockpit eye
 * (0, 2.35, -24.2) so it sits cleanly past near=1.4 m, frames the lower 24% & side corners of
 * a 40-deg vFOV cockpit view like a true flight simulator, and keeps the runway/PAPI/HGS 100% clear.
 */
export type CockpitPanelId = 'pfd' | 'nd-eicas' | 'mcp' | 'efb';

interface CockpitPanelSpec {
  readonly id: CockpitPanelId;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly w: number;
  readonly h: number;
  readonly rotX: number;
  readonly rotY: number;
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
}

/**
 * Shared 3D flight-deck quad layout used by BOTH `buildCockpitScreensGeometry()` and the
 * analytical zero-allocation `hitTestCockpitPanel()` ray-quad picker.
 */
export const COCKPIT_PANELS: readonly CockpitPanelSpec[] = [
  // Authentic Captain's Left-Seat B787-8/9 layout with EXACT 1:1 canvas-to-quad aspect parity (ZERO horizontal stretch!):
  // 1. Captain Wide PFD dead-ahead of Captain eye: canvas 432x304 (1.421:1) -> quad 0.366x0.258 (1.419:1)
  { id: 'pfd', cx: -0.02, cy: -0.484, cz: -1.68, w: 0.366, h: 0.258, rotX: -0.09, rotY: 0, u0: 8 / 1024, v0: 200 / 512, u1: 440 / 1024, v1: 504 / 512 },
  // 2. Inboard ND + GEnx-1B EICAS to Captain's right: canvas 564x304 (1.855:1) -> quad 0.478x0.258 (1.853:1)
  { id: 'nd-eicas', cx: 0.435, cy: -0.484, cz: -1.68, w: 0.478, h: 0.258, rotX: -0.09, rotY: -0.06, u0: 452 / 1024, v0: 200 / 512, u1: 1016 / 1024, v1: 504 / 512 },
  // 3. Mode Control Panel (MCP) shifted right above PFD/ND: canvas 740x156 (4.744:1) -> quad 0.546x0.115 (4.748:1)
  { id: 'mcp', cx: 0.34, cy: -0.292, cz: -1.69, w: 0.546, h: 0.115, rotX: -0.05, rotY: -0.04, u0: 8 / 1024, v0: 8 / 512, u1: 748 / 1024, v1: 164 / 512 },
  // 4. Captain's Left-Sill KPC EFB Flight Tablet: canvas 256x188 (1.362:1) -> quad 0.258x0.190 (1.358:1)
  { id: 'efb', cx: -0.73, cy: -0.190, cz: -1.58, w: 0.258, h: 0.190, rotX: -0.06, rotY: 0.52, u0: 760 / 1024, v0: 8 / 512, u1: 1016 / 1024, v1: 196 / 512 },
] as const;

/**
 * Build the 3D Boeing 787-8/9 Captain's Left-Seat flight deck interior (asymmetric Captain-side
 * curved left A-pillar & side console, right-of-center windshield dividing post, contoured sloping
 * glareshield overhang, Captain EFIS control panel, recessed 1:1 PFD/ND/MCP/EFB bezels, right-hand
 * center pedestal with GEnx-1B thrust levers / speedbrake / flaps, and centered Captain Control Yoke).
 * Rendered in 1 shared draw call ONLY when cameraMode === 'cockpit'.
 */
function buildCockpitFrameGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const dashCharcoal: RGB = [0.052, 0.062, 0.078];
  const bezelDark: RGB = [0.022, 0.028, 0.038];
  const metalKnob: RGB = [0.34, 0.38, 0.44];
  const flapWhite: RGB = [0.76, 0.80, 0.84];
  const yokeCharcoal: RGB = [0.044, 0.050, 0.062];

  // Contoured asymmetric Boeing 787 glareshield coaming deck + anti-glare overhang visor
  // (bottom face >= -0.228 strictly above pilot ray to MCP top edge -0.238 -> 0% display occlusion!)
  const centerDash = new THREE.BoxGeometry(1.78, 0.028, 0.24);
  centerDash.translate(0.32, -0.214, -1.84);
  parts.push(tagGeo(centerDash, dashCharcoal, MAT_COCKPIT, ANIM_RIGID));
  const glareOverhang = new THREE.BoxGeometry(1.48, 0.020, 0.14);
  glareOverhang.rotateX(0.08);
  glareOverhang.translate(0.30, -0.208, -1.725);
  parts.push(tagGeo(glareOverhang, [0.064, 0.072, 0.086], MAT_COCKPIT, ANIM_RIGID));
  const glareLip = new THREE.BoxGeometry(1.46, 0.013, 0.024);
  glareLip.translate(0.30, -0.215, -1.658);
  parts.push(tagGeo(glareLip, [0.088, 0.098, 0.112], MAT_COCKPIT, ANIM_RIGID));

  // Sloping Captain's left glareshield wing dropping gracefully toward left side window (strictly behind EFB -> 0% occlusion!)
  const leftGlareSlope = new THREE.BoxGeometry(0.54, 0.030, 0.18);
  leftGlareSlope.rotateZ(0.28);
  leftGlareSlope.rotateY(0.22);
  leftGlareSlope.translate(-0.62, -0.320, -1.82);
  parts.push(tagGeo(leftGlareSlope, dashCharcoal, MAT_COCKPIT, ANIM_RIGID));

  // Solid matte charcoal lower instrument bulkhead sealing cleanly beneath glareshield with zero slit
  const lowerBulkhead = new THREE.BoxGeometry(5.20, 1.45, 0.08);
  lowerBulkhead.translate(0.25, -0.96, -1.80);
  parts.push(tagGeo(lowerBulkhead, [0.040, 0.048, 0.062], MAT_COCKPIT, ANIM_RIGID));

  // Recessed Boeing 787 MCP fascia bezel shifted right (+0.34) + Captain's Left EFIS control panel (-0.10)
  const mcpBezel = new THREE.BoxGeometry(0.58, 0.125, 0.034);
  mcpBezel.rotateX(-0.05);
  mcpBezel.rotateY(-0.04);
  mcpBezel.translate(0.34, -0.292, -1.714);
  parts.push(tagGeo(mcpBezel, [0.070, 0.084, 0.104], MAT_COCKPIT, ANIM_RIGID));

  // Captain's Left EFIS control panel (BARO / MINS / MAP / RANGE directly above Captain PFD, left of MCP!)
  const captEfis = new THREE.BoxGeometry(0.26, 0.116, 0.030);
  captEfis.rotateX(-0.05);
  captEfis.translate(-0.10, -0.292, -1.712);
  parts.push(tagGeo(captEfis, [0.060, 0.072, 0.090], MAT_COCKPIT, ANIM_RIGID));
  const darkRotary: RGB = [0.14, 0.17, 0.21];
  for (const kx of [-0.18, -0.10, -0.02]) {
    const knob = new THREE.CylinderGeometry(0.011, 0.013, 0.020, 8);
    knob.rotateX(Math.PI * 0.5 - 0.05);
    knob.translate(kx, -0.292, -1.690);
    parts.push(tagGeo(knob, darkRotary, MAT_COCKPIT, ANIM_RIGID));
  }
  // Captain's left angled side console wing (Clock & Map-Light dimmer knobs strictly below EFB & left of PFD!)
  const leftConsoleWing = new THREE.BoxGeometry(0.36, 0.24, 0.036);
  leftConsoleWing.rotateX(-0.08);
  leftConsoleWing.rotateY(0.34);
  leftConsoleWing.translate(-0.46, -0.478, -1.705);
  parts.push(tagGeo(leftConsoleWing, [0.054, 0.062, 0.076], MAT_COCKPIT, ANIM_RIGID));
  for (let dk = 0; dk < 2; dk++) {
    const dial = new THREE.CylinderGeometry(0.012, 0.014, 0.015, 8);
    dial.rotateX(Math.PI * 0.5);
    dial.rotateY(0.34);
    dial.translate(-0.39 - dk * 0.072, -0.425 - dk * 0.022, -1.682 + dk * 0.024);
    parts.push(tagGeo(dial, darkRotary, MAT_COCKPIT, ANIM_RIGID));
  }

  // Right-hand Center Pedestal (shifted to Captain's right x = +0.26 where Captain's right hand rests on throttles!)
  const pedX = 0.26;
  const pedestal = new THREE.BoxGeometry(0.32, 0.16, 0.24);
  pedestal.translate(pedX, -0.785, -1.64);
  parts.push(tagGeo(pedestal, [0.045, 0.052, 0.065], MAT_COCKPIT, ANIM_RIGID));

  // Mode 16: Twin GEnx-1B Center Pedestal Thrust Levers (on Captain's right-hand aisle at pedX = +0.26;
  // tops stay strictly below ND/EICAS bottom sightline for 0% occlusion!)
  const thrPivotY = -0.705;
  const thrPivotZ = -1.625;
  const ANIM_THRUST: AnimVec4 = [16, thrPivotY, thrPivotZ, 0];
  const ANIM_THRUST_REV: AnimVec4 = [16, thrPivotY, thrPivotZ, 1];
  for (const s of [-1, 1] as const) {
    const stalk = new THREE.BoxGeometry(0.014, 0.086, 0.018);
    stalk.translate(pedX + s * 0.017, thrPivotY + 0.043, thrPivotZ);
    parts.push(tagGeo(stalk, metalKnob, MAT_METAL, ANIM_THRUST));
    const grip = new THREE.BoxGeometry(0.028, 0.020, 0.028);
    grip.translate(pedX + s * 0.017, thrPivotY + 0.088, thrPivotZ);
    parts.push(tagGeo(grip, bezelDark, MAT_COCKPIT, ANIM_THRUST));
    const revPaddle = new THREE.BoxGeometry(0.022, 0.024, 0.008);
    revPaddle.translate(pedX + s * 0.017, thrPivotY + 0.078, thrPivotZ - 0.020);
    parts.push(tagGeo(revPaddle, metalKnob, MAT_METAL, ANIM_THRUST_REV));
  }

  // Mode 17: Left Pedestal Speedbrake Handle (pedX - 0.098, top -0.630 > -0.66 & cleanly below PFD/ND!)
  const sbPivotY = -0.705;
  const sbPivotZ = -1.605;
  const ANIM_SPEEDBRAKE: AnimVec4 = [17, sbPivotY, sbPivotZ, 0];
  const sbStalk = new THREE.BoxGeometry(0.012, 0.066, 0.014);
  sbStalk.translate(pedX - 0.098, sbPivotY + 0.033, sbPivotZ);
  parts.push(tagGeo(sbStalk, metalKnob, MAT_METAL, ANIM_SPEEDBRAKE));
  const sbKnob = new THREE.BoxGeometry(0.030, 0.014, 0.024);
  sbKnob.translate(pedX - 0.098, sbPivotY + 0.070, sbPivotZ);
  parts.push(tagGeo(sbKnob, bezelDark, MAT_COCKPIT, ANIM_SPEEDBRAKE));

  // Mode 18: Right Pedestal White-Capped Boeing 787 Flaps Lever (pedX + 0.098, top -0.630 > -0.66 & cleanly below ND!)
  const flpPivotY = -0.705;
  const flpPivotZ = -1.605;
  const ANIM_FLAPS_LEVER: AnimVec4 = [18, flpPivotY, flpPivotZ, 0];
  const flpStalk = new THREE.BoxGeometry(0.012, 0.066, 0.014);
  flpStalk.translate(pedX + 0.098, flpPivotY + 0.033, flpPivotZ);
  parts.push(tagGeo(flpStalk, metalKnob, MAT_METAL, ANIM_FLAPS_LEVER));
  const flpCap = new THREE.BoxGeometry(0.034, 0.014, 0.026);
  flpCap.translate(pedX + 0.098, flpPivotY + 0.070, flpPivotZ);
  parts.push(tagGeo(flpCap, flapWhite, MAT_COCKPIT, ANIM_FLAPS_LEVER));

  // Mode 19: Sculpted Boeing 787-8/9 Captain Control Yoke DEAD AHEAD OF CAPTAIN (yokeX = -0.02, directly beneath PFD!)
  // Horn tops at y = -0.620 stay strictly below PFD bottom ray at z=-1.52 (-0.571) -> 0% occlusion!
  const yokeX = -0.02;
  const yokeY = -0.705;
  const yokeZ = -1.52;
  const ANIM_YOKE_COL: AnimVec4 = [19, yokeX, yokeY, 0];
  const ANIM_YOKE_WHEEL: AnimVec4 = [19, yokeX, yokeY, 1];
  const yokeCol = new THREE.CylinderGeometry(0.022, 0.028, 0.17, 6, 1, true);
  yokeCol.translate(yokeX, yokeY - 0.085, yokeZ);
  parts.push(tagGeo(yokeCol, yokeCharcoal, MAT_COCKPIT, ANIM_YOKE_COL));
  const yokeHub = new THREE.BoxGeometry(0.076, 0.056, 0.050);
  yokeHub.translate(yokeX, yokeY, yokeZ);
  parts.push(tagGeo(yokeHub, bezelDark, MAT_COCKPIT, ANIM_YOKE_WHEEL));
  const yokeTrimPlate = new THREE.BoxGeometry(0.062, 0.016, 0.044);
  yokeTrimPlate.translate(yokeX, yokeY + 0.032, yokeZ);
  parts.push(tagGeo(yokeTrimPlate, [0.58, 0.62, 0.68], MAT_METAL, ANIM_YOKE_WHEEL));
  const yokeTrimPointer = new THREE.BoxGeometry(0.010, 0.012, 0.048);
  yokeTrimPointer.translate(yokeX, yokeY + 0.041, yokeZ);
  parts.push(tagGeo(yokeTrimPointer, flapWhite, MAT_COCKPIT, ANIM_YOKE_WHEEL));
  const yokeBar = new THREE.BoxGeometry(0.244, 0.026, 0.030);
  yokeBar.translate(yokeX, yokeY - 0.005, yokeZ);
  parts.push(tagGeo(yokeBar, yokeCharcoal, MAT_COCKPIT, ANIM_YOKE_WHEEL));
  for (const s of [-1, 1] as const) {
    const elbow = new THREE.BoxGeometry(0.032, 0.034, 0.032);
    elbow.rotateZ(s * 0.42);
    elbow.translate(yokeX + s * 0.112, yokeY + 0.004, yokeZ);
    parts.push(tagGeo(elbow, yokeCharcoal, MAT_COCKPIT, ANIM_YOKE_WHEEL));
    const horn = new THREE.CylinderGeometry(0.014, 0.016, 0.082, 6);
    horn.rotateZ(s * -0.11);
    horn.translate(yokeX + s * 0.119, yokeY + 0.043, yokeZ);
    parts.push(tagGeo(horn, bezelDark, MAT_COCKPIT, ANIM_YOKE_WHEEL));
    const thumbBoss = new THREE.BoxGeometry(0.022, 0.024, 0.026);
    thumbBoss.translate(yokeX + s * 0.106, yokeY + 0.068, yokeZ + 0.010);
    parts.push(tagGeo(thumbBoss, [0.16, 0.19, 0.23], MAT_COCKPIT, ANIM_YOKE_WHEEL));
  }

  // Exact 1:1 recessed bezel surrounds behind Captain PFD (-0.02) and Inboard ND/EICAS (+0.435)
  const pfdBezel = new THREE.BoxGeometry(0.396, 0.278, 0.034);
  pfdBezel.rotateX(-0.09);
  pfdBezel.translate(-0.02, -0.484, -1.704);
  parts.push(tagGeo(pfdBezel, bezelDark, MAT_COCKPIT, ANIM_RIGID));
  const ndBezel = new THREE.BoxGeometry(0.508, 0.278, 0.034);
  ndBezel.rotateX(-0.09);
  ndBezel.rotateY(-0.06);
  ndBezel.translate(0.435, -0.484, -1.704);
  parts.push(tagGeo(ndBezel, bezelDark, MAT_COCKPIT, ANIM_RIGID));

  // Captain's parked black windshield wiper resting neatly along left-center front glass sill
  const wiperL = new THREE.BoxGeometry(0.44, 0.015, 0.016);
  wiperL.rotateZ(0.065);
  wiperL.translate(0.16, -0.195, -1.89);
  parts.push(tagGeo(wiperL, [0.016, 0.018, 0.024], MAT_COCKPIT, ANIM_RIGID));
  const wiperR = new THREE.BoxGeometry(0.42, 0.015, 0.016);
  wiperR.rotateZ(-0.065);
  wiperR.translate(0.96, -0.195, -1.89);
  parts.push(tagGeo(wiperR, [0.016, 0.018, 0.024], MAT_COCKPIT, ANIM_RIGID));

  // ASYMMETRIC CAPTAIN'S SEAT WINDSHIELD PILLARS (SkyHaul 00:14 signature left-seat framing!):
  // 1. Close curved Captain's Left A-pillar framing left windshield corner (x = -0.88, cleanly clear of EFB!)
  const leftPillar = new THREE.BoxGeometry(0.088, 1.38, 0.12);
  leftPillar.rotateZ(-0.20);
  leftPillar.rotateY(0.32);
  leftPillar.translate(-0.88, 0.16, -1.76);
  parts.push(tagGeo(leftPillar, dashCharcoal, MAT_COCKPIT, ANIM_RIGID));
  // 2. Iconic Boeing 787 CENTER WINDSHIELD DIVIDING POST off to the Captain's RIGHT (x = +0.62, y >= -0.20 -> 0% MCP/ND occlusion!)
  const centerPost = new THREE.BoxGeometry(0.064, 0.92, 0.10);
  centerPost.rotateZ(0.04);
  centerPost.translate(0.62, 0.25, -1.86);
  parts.push(tagGeo(centerPost, dashCharcoal, MAT_COCKPIT, ANIM_RIGID));
  // 3. Far-right First Officer side A-pillar framing right edge of viewport (x = +1.48)
  const rightPillar = new THREE.BoxGeometry(0.088, 1.38, 0.12);
  rightPillar.rotateZ(0.18);
  rightPillar.rotateY(-0.28);
  rightPillar.translate(1.48, 0.16, -1.72);
  parts.push(tagGeo(rightPillar, dashCharcoal, MAT_COCKPIT, ANIM_RIGID));

  // Asymmetric curved overhead windshield brow sweeping from close left A-pillar across center post to FO side
  const leftBrow = new THREE.BoxGeometry(0.76, 0.088, 0.26);
  leftBrow.rotateY(0.24);
  leftBrow.rotateZ(0.10);
  leftBrow.translate(-0.46, 0.620, -1.78);
  parts.push(tagGeo(leftBrow, dashCharcoal, MAT_COCKPIT, ANIM_RIGID));
  const centerBrow = new THREE.BoxGeometry(1.42, 0.088, 0.28);
  centerBrow.translate(0.46, 0.655, -1.84);
  parts.push(tagGeo(centerBrow, dashCharcoal, MAT_COCKPIT, ANIM_RIGID));
  const overheadFascia = new THREE.BoxGeometry(1.16, 0.046, 0.22);
  overheadFascia.rotateX(0.32);
  overheadFascia.translate(0.34, 0.635, -1.65);
  parts.push(tagGeo(overheadFascia, [0.068, 0.078, 0.094], MAT_COCKPIT, ANIM_RIGID));
  // Standby magnetic compass housing mounted right at top of center windshield post (+0.62)!
  const compassPod = new THREE.BoxGeometry(0.11, 0.056, 0.088);
  compassPod.translate(0.62, 0.598, -1.80);
  parts.push(tagGeo(compassPod, bezelDark, MAT_COCKPIT, ANIM_RIGID));
  // Captain's overhead curved grab-handle (top-left brow, matching SkyHaul 00:14!)
  const grabBar = new THREE.CylinderGeometry(0.011, 0.011, 0.24, 6, 1, true);
  grabBar.rotateZ(Math.PI * 0.5 - 0.14);
  grabBar.rotateY(0.22);
  grabBar.translate(-0.34, 0.585, -1.75);
  parts.push(tagGeo(grabBar, bezelDark, MAT_COCKPIT, ANIM_RIGID));
  const grabPost = new THREE.BoxGeometry(0.018, 0.042, 0.018);
  grabPost.translate(-0.44, 0.610, -1.76);
  parts.push(tagGeo(grabPost, metalKnob, MAT_METAL, ANIM_RIGID));

  // Captain's Left-Sill KPC EFB Flight Tablet rugged casing & swivel mount arm (exact Ry * Rx parity with EFB quad!)
  const efbMount = new THREE.BoxGeometry(0.12, 0.030, 0.030);
  efbMount.translate(-0.83, -0.195, -1.64);
  parts.push(tagGeo(efbMount, metalKnob, MAT_METAL, ANIM_RIGID));
  const efbBody = new THREE.BoxGeometry(0.282, 0.214, 0.022);
  efbBody.rotateX(-0.06);
  efbBody.rotateY(0.52);
  efbBody.translate(-0.742, -0.190, -1.606);
  parts.push(tagGeo(efbBody, bezelDark, MAT_COCKPIT, ANIM_RIGID));

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Build a single 8-triangle UV-mapped BufferGeometry holding all 4 live Boeing 787 flight-deck
 * display quads (Captain Wide PFD, ND + GEnx-1B EICAS, MCP LED Bar, and Left-Pillar KPC EFB Tablet).
 * Rendered in 1 draw call ONLY when cameraMode === 'cockpit'.
 */
function buildCockpitScreensGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];

  const pushPanel = (
    cx: number,
    cy: number,
    cz: number,
    w: number,
    h: number,
    rotX: number,
    rotY: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
  ) => {
    const hw = w * 0.5;
    const hh = h * 0.5;
    const mat4 = new THREE.Matrix4()
      .makeTranslation(cx, cy, cz)
      .multiply(new THREE.Matrix4().makeRotationY(rotY))
      .multiply(new THREE.Matrix4().makeRotationX(rotX));
    const localPts: Array<[number, number, number, number]> = [
      [-hw, -hh, u0, v0],
      [ hw, -hh, u1, v0],
      [ hw,  hh, u1, v1],
      [-hw,  hh, u0, v1],
    ];
    const worldPts = localPts.map(([lx, ly, lu, lv]) => {
      const v = new THREE.Vector3(lx, ly, 0).applyMatrix4(mat4);
      return [v.x, v.y, v.z, lu, lv] as const;
    });
    for (const idx of [0, 1, 2, 0, 2, 3]) {
      const p = worldPts[idx];
      pos.push(p[0], p[1], p[2]);
      uv.push(p[3], p[4]);
    }
  };

  for (let i = 0; i < COCKPIT_PANELS.length; i++) {
    const p = COCKPIT_PANELS[i];
    pushPanel(p.cx, p.cy, p.cz, p.w, p.h, p.rotX, p.rotY, p.u0, p.v0, p.u1, p.v1);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return geo;
}

interface AirlinerShaderUniforms {
  uWingFlex: { value: number };
  uFlapDeploy: { value: number };
  uSpoilers: { value: THREE.Vector4 };
  uAileron: { value: number };
  uElevator: { value: number };
  uRudder: { value: number };
  uThrottle: { value: number };
  uReverser: { value: number };
  uGearSquat: { value: number };
  uBogieTilt: { value: number };
  uTireSpin: { value: number };
  uNoseTireSpin: { value: number };
  uGearDoor: { value: number };
  uInnerGearDoor: { value: number };
  uLandingGlow: { value: number };
}

/**
 * Lazily generate the 2048x1024 KPC / Boeing 787-8 "Concept 02: Triton Teal" livery & aerospace skin atlas
 * (#1B363D Deep Teal-Navy, #64BEC6 Triton Teal, #FFFFFF Base White, JA802K, KPC + camera aperture tail emblem).
 * Port & Starboard fuselage and vertical fin bands are drawn separately so all typography reads L->R on both sides.
 * Returns a 1x1 transparent DataTexture fallback in headless Node test environments.
 */
function buildAirlinerLiveryTexture(): THREE.Texture {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    const fallback = new THREE.DataTexture(new Uint8Array([255, 255, 255, 0]), 1, 1);
    fallback.needsUpdate = true;
    return fallback;
  }
  const W = 2048;
  const H = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const fallback = new THREE.DataTexture(new Uint8Array([255, 255, 255, 0]), 1, 1);
    fallback.needsUpdate = true;
    return fallback;
  }

  // Fill opaque base across entire canvas so mipmap filtering never bleeds transparent black from gutters
  ctx.fillStyle = '#d4dce3';
  ctx.fillRect(0, 0, W, H);

  const DEEP_TEAL = '#1B363D';
  const TRITON_TEAL = '#64BEC6';

  const paintFuselageBand = (yTop: number, bandH: number, isStarboard: boolean) => {
    const xPad = 16;
    const xSpan = W - xPad * 2;
    const px = (z: number) => xPad + ((isStarboard ? (28.5 - z) : (z + 28.5)) / 57.0) * xSpan;
    const py = (y: number) => yTop + (1 - clamp((y + 3.2) / 6.4, 0, 1)) * bandH;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, yTop, W, bandH);
    ctx.clip();

    // 1. Clean crisp white upper fuselage & soft cool-silver underside shading
    ctx.fillStyle = '#d8e0e6';
    ctx.fillRect(0, yTop, W, bandH);

    const bellyGrad = ctx.createLinearGradient(0, py(2.8), 0, py(-3.0));
    bellyGrad.addColorStop(0.0, 'rgba(252, 254, 255, 0.34)');
    bellyGrad.addColorStop(0.56, 'rgba(226, 233, 239, 0.0)');
    bellyGrad.addColorStop(0.74, 'rgba(170, 182, 194, 0.38)');
    bellyGrad.addColorStop(1.0, 'rgba(144, 156, 170, 0.62)');
    ctx.fillStyle = bellyGrad;
    ctx.fillRect(0, yTop, W, bandH);

    // Subtle light-silver belly fairing contour
    ctx.beginPath();
    ctx.moveTo(px(-28.5), py(-1.42));
    ctx.lineTo(px(11.0), py(-1.42));
    ctx.quadraticCurveTo(px(19.0), py(-1.18), px(28.5), py(0.52));
    ctx.lineTo(px(28.5), yTop + bandH);
    ctx.lineTo(px(-28.5), yTop + bandH);
    ctx.closePath();
    ctx.fillStyle = '#c4cdd6';
    ctx.fill();

    // 2. Concept 02 "Triton Teal" Sweeping Mid-to-Tail Wave (#1B363D upper wave + #64BEC6 lower ribbon)
    // Lower Triton Teal flowing ribbon from mid-wing root curving up cleanly into tailcone/fin trailing edge
    ctx.beginPath();
    ctx.moveTo(px(-2.0), py(-0.28));
    ctx.bezierCurveTo(px(6.5), py(-0.18), px(14.5), py(0.18), px(22.5), py(1.38));
    ctx.lineTo(px(28.5), py(2.45));
    ctx.lineTo(px(28.5), py(1.62));
    ctx.bezierCurveTo(px(21.5), py(0.65), px(13.5), py(-0.42), px(2.5), py(-0.78));
    ctx.lineTo(px(-2.0), py(-0.46));
    ctx.closePath();
    ctx.fillStyle = TRITON_TEAL;
    ctx.fill();

    // Upper Deep Teal-Navy (#1B363D) bold sweeping band rising seamlessly into the vertical stabilizer root
    ctx.beginPath();
    ctx.moveTo(px(-2.2), py(-0.16));
    ctx.bezierCurveTo(px(7.0), py(0.06), px(14.2), py(0.45), px(19.2), py(1.62));
    ctx.quadraticCurveTo(px(21.4), py(2.38), px(22.6), py(3.25));
    ctx.lineTo(px(28.5), py(3.25));
    ctx.lineTo(px(28.5), py(2.05));
    ctx.bezierCurveTo(px(21.2), py(1.00), px(13.6), py(-0.08), px(2.2), py(-0.48));
    ctx.lineTo(px(-2.2), py(-0.28));
    ctx.closePath();
    ctx.fillStyle = DEEP_TEAL;
    ctx.fill();

    // 3. Forward "KPC" Bold Italic Emblem & Triton Teal Twin Underline Bar (between Door L1 & L2)
    const kpcX = px(-14.6);
    ctx.save();
    ctx.translate(kpcX, py(1.76));
    ctx.transform(1, 0, -0.18, 1, 0, 0); // crisp aviation forward slant matching blueprint
    ctx.fillStyle = DEEP_TEAL;
    ctx.font = '900 44px "Segoe UI", "Inter", "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('KPC', 0, 0);
    ctx.restore();

    // Twin #1B363D + #64BEC6 underline bar cleanly beneath the forward window row (z = -18.0 .. -11.3)
    const barX0 = Math.min(px(-18.0), px(-11.3));
    const barW = Math.abs(px(-11.3) - px(-18.0));
    ctx.fillStyle = DEEP_TEAL;
    ctx.fillRect(barX0, py(0.24), barW, 5.2);
    ctx.fillStyle = TRITON_TEAL;
    ctx.fillRect(barX0 + 6, py(0.24) + 5.2, barW - 12, 3.6);

    // 4. Mid-Forward Tagline behind Door L2: "Inspiration of KYOTO" / "KUAS Photography Club"
    const tagX = px(-4.6);
    ctx.fillStyle = DEEP_TEAL;
    ctx.font = '600 13px "Segoe UI", "Inter", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Inspiration of KYOTO', tagX, py(2.04));
    ctx.font = '800 17px "Segoe UI", "Inter", Arial, sans-serif';
    ctx.fillText('KUAS Photography Club', tagX, py(1.62));

    // 5. Rear Civil Registration "JA802K" cleanly below the Triton Teal sweep
    ctx.fillStyle = DEEP_TEAL;
    ctx.font = '800 17px "Consolas", "Segoe UI", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('JA802K', px(14.0), py(-0.62));

    // 6. Nose radome dielectric ring & silver lightning diverter strips
    ctx.strokeStyle = 'rgba(66, 78, 96, 0.58)';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(px(-26.75), yTop);
    ctx.lineTo(px(-26.75), yTop + bandH);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(118, 132, 150, 0.68)';
    ctx.lineWidth = 1.4;
    for (const dy of [-0.75, -0.35, 0.08, 0.48]) {
      ctx.beginPath();
      ctx.moveTo(px(-28.45), py(-0.94 + dy * 0.35));
      ctx.lineTo(px(-26.85), py(-0.76 + dy * 1.05));
      ctx.stroke();
    }

    // 7. Subtle circumferential Boeing 787 barrel section joins & lower-deck cargo doors
    const sectionZs = [-22.3, -16.8, -11.2, -5.4, 0.6, 6.4, 12.2, 18.4, 24.0];
    ctx.strokeStyle = 'rgba(60, 74, 92, 0.20)';
    ctx.lineWidth = 1.2;
    for (const sz of sectionZs) {
      ctx.beginPath();
      ctx.moveTo(px(sz), yTop);
      ctx.lineTo(px(sz), yTop + bandH);
      ctx.stroke();
    }

    const drawCargoDoor = (cz: number, cw: number, ch: number) => {
      const x0 = Math.min(px(cz - cw * 0.5), px(cz + cw * 0.5));
      const w0 = Math.abs(px(cz + cw * 0.5) - px(cz - cw * 0.5));
      const y0 = py(-0.88);
      const h0 = py(-0.88 - ch) - y0;
      ctx.strokeStyle = 'rgba(54, 66, 84, 0.62)';
      ctx.lineWidth = 1.7;
      ctx.strokeRect(x0, y0, w0, h0);
      ctx.fillStyle = 'rgba(85, 98, 118, 0.26)';
      ctx.fillRect(x0 + 3, y0 + 2, w0 - 6, 3);
      ctx.fillStyle = 'rgba(195, 52, 40, 0.68)';
      ctx.fillRect(x0 + w0 * 0.38, y0 + h0 * 0.72, w0 * 0.24, 2.5);
    };
    if (isStarboard) {
      drawCargoDoor(-13.6, 2.55, 1.15);
      drawCargoDoor(11.6, 2.35, 1.08);
    } else {
      drawCargoDoor(-22.2, 0.95, 0.65);
      drawCargoDoor(15.2, 1.15, 0.72);
    }

    for (const dz of [-20.32, -8.92, 7.52, 17.76]) {
      const x0 = Math.min(px(dz - 0.52), px(dz + 0.52));
      const w0 = Math.abs(px(dz + 0.52) - px(dz - 0.52));
      const y0 = py(1.48);
      const h0 = py(-0.42) - y0;
      ctx.strokeStyle = 'rgba(176, 48, 40, 0.38)';
      ctx.lineWidth = 1.1;
      ctx.strokeRect(x0, y0, w0, h0);
    }
    const sx = px(-23.5);
    ctx.strokeStyle = 'rgba(190, 46, 38, 0.72)';
    ctx.lineWidth = 1.4;
    ctx.strokeRect(sx - 6, py(-0.42) - 4, 12, 8);

    ctx.restore();
  };

  const paintFinSide = (xLeft: number, sideW: number, yTop: number, bandH: number, isStarboard: boolean) => {
    const px = (z: number) => xLeft + ((isStarboard ? (28.8 - z) : (z - 14.0)) / 14.8) * sideW;
    const py = (y: number) => yTop + (1 - clamp((y - 1.2) / 12.8, 0, 1)) * bandH;

    ctx.save();
    ctx.beginPath();
    ctx.rect(xLeft, yTop, sideW, bandH);
    ctx.clip();

    // 1. Base Deep Teal-Navy (#1B363D) across main vertical stabilizer
    const bg = ctx.createLinearGradient(xLeft, yTop + bandH, xLeft + sideW, yTop);
    bg.addColorStop(0.0, '#162d33');
    bg.addColorStop(0.55, DEEP_TEAL);
    bg.addColorStop(1.0, '#142a30');
    ctx.fillStyle = bg;
    ctx.fillRect(xLeft, yTop, sideW, bandH);

    // 2. Iconic Triton Teal (#64BEC6) sweeping trailing-edge wedge (exact blueprint silhouette along VFIN_STATIONS)
    ctx.beginPath();
    ctx.moveTo(px(23.85), py(1.2));
    ctx.lineTo(px(28.8), py(1.2));
    ctx.lineTo(px(28.8), py(14.0));
    ctx.lineTo(px(27.55), py(14.0));
    ctx.quadraticCurveTo(px(25.95), py(7.6), px(23.85), py(1.2));
    ctx.closePath();
    ctx.fillStyle = TRITON_TEAL;
    ctx.fill();

    // 3. Bold Diagonal White "KPC" Wordmark centered along the VFIN_STATIONS spine (reads L->R both sides, zero edge clip)
    ctx.save();
    ctx.translate(px(24.35), py(8.35));
    ctx.rotate(isStarboard ? 0.66 : -0.66);
    ctx.fillStyle = '#f4f8fa';
    ctx.font = '900 66px "Segoe UI", "Inter", "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('KPC', 0, 0);
    ctx.restore();

    // 4. Crisp White 6-Blade Camera Aperture Iris Icon nestled cleanly below KPC
    ctx.save();
    ctx.translate(px(24.55), py(4.95));
    const R = 19;
    ctx.strokeStyle = '#f2f7f9';
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#f2f7f9';
    for (let i = 0; i < 6; i++) {
      const a0 = (i * Math.PI) / 3;
      const a1 = a0 + 0.78;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a0) * 8, Math.sin(a0) * 8);
      ctx.lineTo(Math.cos(a0 + 0.16) * (R - 2), Math.sin(a0 + 0.16) * (R - 2));
      ctx.lineTo(Math.cos(a1) * (R - 2), Math.sin(a1) * (R - 2));
      ctx.lineTo(Math.cos(a1 - 0.18) * 8, Math.sin(a1 - 0.18) * 8);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();

    // 5. Rudder hinge seam aligned to exact VFIN_STATIONS CUT=0.745 (y=1.35: z=22.20 -> y=13.8: z=27.91)
    ctx.strokeStyle = 'rgba(8, 18, 22, 0.45)';
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    ctx.moveTo(px(22.20), py(1.35));
    ctx.lineTo(px(27.91), py(13.8));
    ctx.stroke();

    ctx.restore();
  };

  paintFuselageBand(12, 316, false);
  paintFuselageBand(354, 316, true);
  paintFinSide(16, 992, 696, 316, false);
  paintFinSide(1040, 992, 696, 316, true);

  const tex = new THREE.CanvasTexture(canvas);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

function createAirlinerMaterials(env: Env): {
  mat: THREE.ShaderMaterial;
  depthMat: THREE.ShaderMaterial;
  uniforms: AirlinerShaderUniforms;
  liveryTex: THREE.Texture;
} {
  const liveryTex = buildAirlinerLiveryTexture();
  const uniforms: AirlinerShaderUniforms = {
    uWingFlex: { value: 1.0 },
    uFlapDeploy: { value: 0.0 },
    uSpoilers: { value: new THREE.Vector4(0, 0, 0, 0) },
    uAileron: { value: 0.0 },
    uElevator: { value: 0.0 },
    uRudder: { value: 0.0 },
    uThrottle: { value: 0.64 },
    uReverser: { value: 0.0 },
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
      uniform float uThrottle;
      uniform float uReverser;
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
      varying vec3 vViewLocal;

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
          // Real B787 single-slotted Fowler kinematics: flap nose stays tucked cleanly under
          // the overhanging upper trailing-edge shroud with zero open daylight gap through the wing.
          // Negative travel payload marks the hinged high-speed flaperon between inboard/outboard flaps.
          float f = uFlapDeploy;
          bool flaperon = aAnim.w < 0.0;
          float roll = flaperon ? -sign(pos.x) * uAileron * 0.20 : 0.0;
          float angle = f * (flaperon ? 0.28 : 0.4363323) + roll;
          float travel = abs(aAnim.w) * (f * (0.76 + 0.16 * f) + 0.25 * abs(roll));
          vec2 shift = vec2(-travel * (0.18 + 0.15 * f), travel * 0.84);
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
        } else if (mode == 16.0) {
          // Mode 16: Twin GEnx-1B center-pedestal thrust levers + reverse-thrust interlock paddles (aAnim.w > 0.5)
          float thrAng = mix(0.32, -0.42, clamp(uThrottle, 0.0, 1.0));
          rotateSection(pos.yz, nrm.yz, aAnim.yz, thrAng);
          if (aAnim.w > 0.5 && uReverser > 0.01) {
            float rev = clamp(uReverser, 0.0, 1.0);
            float ct = cos(thrAng), st = sin(thrAng);
            // Lift metallic interlock paddle cleanly upward above black grip & tilt aft on rollout reverse
            pos.yz += vec2(ct, st) * (rev * 0.026);
            vec2 revPivot = aAnim.yz + vec2(ct * 0.145 - st * (-0.017), st * 0.145 + ct * (-0.017));
            rotateSection(pos.yz, nrm.yz, revPivot, rev * 0.52);
          }
        } else if (mode == 17.0) {
          // Mode 17: Left pedestal speedbrake lever (0 stowed forward -> 1 full UP aft)
          float sbAng = mix(-0.18, 0.42, clamp(uSpoilers.x, 0.0, 1.0));
          rotateSection(pos.yz, nrm.yz, aAnim.yz, sbAng);
        } else if (mode == 18.0) {
          // Mode 18: Right pedestal white-capped Boeing 787 flaps lever (UP -> F15 -> F30)
          float flpAng = mix(-0.20, 0.38, clamp(uFlapDeploy, 0.0, 1.0));
          rotateSection(pos.yz, nrm.yz, aAnim.yz, flpAng);
        } else if (mode == 19.0) {
          // Mode 19: Captain Boeing 787-8 Control Yoke — column (aAnim.w < 0.5) pitches fore/aft only;
          // wheel & ergonomic horns (aAnim.w > 0.5) bank +/-26 deg around Z & pitch fore/aft cleanly below PFD!
          if (aAnim.w > 0.5) {
            float rollAng = -clamp(uAileron, -1.0, 1.0) * 0.46;
            float c = cos(rollAng), s = sin(rollAng);
            vec2 pivotXY = vec2(aAnim.y, aAnim.z);
            vec2 dxy = pos.xy - pivotXY;
            pos.xy = pivotXY + vec2(dxy.x * c - dxy.y * s, dxy.x * s + dxy.y * c);
            nrm.xy = vec2(nrm.x * c - nrm.y * s, nrm.x * s + nrm.y * c);
          }
          pos.z += clamp(uElevator, -1.0, 1.0) * 0.032;
        }
        if (mode == 0.0 || mode == 6.0 || mode == 8.0 || mode == 9.0 || mode == 10.0 || mode == 13.0 || mode == 14.0) {
          float x = abs(pos.x);
          pos.y += wingFlexDisp(x, uWingFlex);
          // Inverse transpose of the local vertical shear.
          nrm.x -= wingFlexSlope(x, uWingFlex) * sign(pos.x) * nrm.y;
        }
        vec4 wp = modelMatrix * vec4(pos, 1.0);
        vWorld = wp.xyz;
        mat3 rotM = mat3(modelMatrix);
        vNormal = normalize(rotM * nrm);
        vec3 toCam = cameraPosition - wp.xyz;
        // Pure-rotation inverse transform (GLSL 1.00 safe: transpose(rotM) * toCam) for 3D cockpit & window parallax
        vViewLocal = vec3(dot(rotM[0], toCam), dot(rotM[1], toCam), dot(rotM[2], toCam));
        vColor = aColor;
        vSurf = aSurf;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `;

  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env, ...uniforms, uLiveryTex: { value: liveryTex } },
    side: THREE.DoubleSide,
    vertexShader,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${CLOUD_SHADOW_GLSL}
      uniform float uLandingGlow;
      uniform sampler2D uLiveryTex;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vSurf;
      varying vec3 vLocal;
      varying float vAnimMode;
      varying vec3 vViewLocal;

      float coverage(float d, float aa) {
        return 1.0 - smoothstep(-aa, aa, d);
      }
      vec3 softClip(vec3 c, float knee) {
        return c / (1.0 + max(c - knee, vec3(0.0)) * 0.45);
      }
      void main() {
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 col = vColor;
        float sf = floor(vSurf + 0.5);
        vec3 emit = vec3(0.0);

        // Compute screen-space derivatives & continuous atlas UVs in UNIFORM control flow (eliminates
        // non-uniform branch derivative UB and vLocal.x==0 mipmap seam jumps across the fuselage spine/belly).
        float locGrad = max(length(dFdx(vLocal)), length(dFdy(vLocal)));
        float uPortF = mix(16.0 / 2048.0, 2032.0 / 2048.0, clamp((vLocal.z + 28.5) / 57.0, 0.0, 1.0));
        float uStbdF = mix(16.0 / 2048.0, 2032.0 / 2048.0, clamp((28.5 - vLocal.z) / 57.0, 0.0, 1.0));
        float yNormF = clamp((vLocal.y + 3.2) / 6.4, 0.0, 1.0);
        vec4 livPort = texture2D(uLiveryTex, vec2(uPortF, mix(696.0 / 1024.0, 1012.0 / 1024.0, yNormF)));
        vec4 livStbd = texture2D(uLiveryTex, vec2(uStbdF, mix(354.0 / 1024.0, 670.0 / 1024.0, yNormF)));
        float uFinP = mix(16.0 / 2048.0, 1008.0 / 2048.0, clamp((vLocal.z - 14.0) / 14.8, 0.0, 1.0));
        float uFinS = mix(1040.0 / 2048.0, 2032.0 / 2048.0, clamp((28.8 - vLocal.z) / 14.8, 0.0, 1.0));
        float vFinT = mix(12.0 / 1024.0, 328.0 / 1024.0, clamp((vLocal.y - 1.2) / 12.8, 0.0, 1.0));
        vec4 finPort = texture2D(uLiveryTex, vec2(uFinP, vFinT));
        vec4 finStbd = texture2D(uLiveryTex, vec2(uFinS, vFinT));

        vec3 viewDir = normalize(cameraPosition - vWorld);
        vec3 halfRaw = uSunDir + viewDir;
        vec3 halfV = halfRaw / max(length(halfRaw), 1e-4);
        float ndh = max(dot(n, halfV), 0.0);
        float ndv = clamp(dot(n, viewDir), 0.0, 1.0);
        float fres = pow(max(1.0 - ndv, 1e-4), 3.6);
        vec3 refl = reflect(-viewDir, n);
        // Live Sky + Volumetric Cloud Deck / Horizon / Ocean-Urban Earth PBR IBL (0 extra render passes)
        vec3 upperSky = reflectSkyAndClouds(normalize(vec3(refl.x, max(refl.y, 0.02), refl.z)), vWorld, 0.14);
        float dayEnv = smoothstep(-0.08, 0.22, uSunDir.y);
        float lowSunEnv = (1.0 - smoothstep(0.03, 0.34, uSunDir.y)) * smoothstep(-0.04, 0.02, uSunDir.y);
        float horizBand = exp(-abs(refl.y) * 14.0);
        vec3 deepSeaUrban = mix(vec3(0.016, 0.056, 0.078), vec3(0.11, 0.13, 0.15), 0.24 + 0.30 * uSnow);
        vec3 lowerGround = mix(deepSeaUrban, uHorizon * 0.48, smoothstep(-0.72, 0.04, refl.y))
          * (0.28 + 0.72 * dayEnv)
          + vec3(0.45, 0.27, 0.11) * uCity * smoothstep(-0.68, -0.02, refl.y);
        vec3 skyRefl = mix(lowerGround, upperSky, smoothstep(-0.05, 0.07, refl.y))
          + uHorizon * horizBand * (0.18 + 0.24 * lowSunEnv);

        if (sf == 3.0) {
          // Work directly on the curved Boeing 787-8 pressure shell in metres:
          // paintjob-ready neutral composite skin + exact 4-pane 787 panoramic cockpit glazing with 3D parallax interior.
          float z = vLocal.z, y = vLocal.y, x = abs(vLocal.x);
          float aa = clamp(0.55 * locGrad, 0.0035, 0.16);
          vec3 vLoc = vViewLocal / max(length(vViewLocal), 1e-5);

          vec4 livSample = vLocal.x >= 0.0 ? livStbd : livPort;
          vec3 livLin = pow(max(livSample.rgb, vec3(1e-5)), vec3(2.2));

          // Clean neutral analytical fallback for headless Node tests
          float sweep = smoothstep(11.5, 22.8, z);
          vec3 fallbackCol = mix(col, vec3(0.46, 0.50, 0.56), 1.0 - smoothstep(-1.26, -1.12, y - 1.48 * sweep));
          fallbackCol = mix(fallbackCol, vec3(0.56, 0.60, 0.65), 1.0 - smoothstep(-26.82, -26.70, z));
          col = mix(fallbackCol, livLin, livSample.a);

          float glass = 0.0;
          float glassTint = 0.0;
          if (z < -21.8 && y > 0.65) {
            // Iconic Boeing 787-8 4-pane panoramic cockpit windows (2 huge curved front panes + 2 swept-up side panes),
            // separated by crisp fuselage-white structural center post & angled A-pillars (NOT an Airbus black mask).
            // Azimuthal wrap around cockpit vertical axis z=-22.50 keeps center pillar & panes zero-skew across rake!
            float theta = atan(x, max(0.02, -22.50 - z));
            float sLat = theta * 2.48;

            // Pane 1 (Front panoramic windshield): tall rounded quad with gentle smiling downward center sill
            float dLeft1 = 0.056 - sLat;
            float dRight1 = sLat - (1.36 + 0.14 * (y - 1.48));
            float dBot1 = (1.06 + 0.048 * sLat) - y;
            float dTop1 = y - (1.92 + 0.048 * sLat);
            vec2 q1 = vec2(max(dLeft1, dRight1), max(dBot1, dTop1));
            float dPane1 = length(max(q1 + 0.11, 0.0)) + min(max(q1.x + 0.11, q1.y + 0.11), 0.0) - 0.11;

            // Pane 2 (Iconic Boeing 787 large side window): crisp white 16 cm A-pillar gap, aligned sill & sharply swept-up aft edge
            float dLeft2 = (1.52 + 0.14 * (y - 1.48)) - sLat;
            float dRight2 = sLat - (3.60 - 0.16 * max(0.0, 1.72 - y));
            float sill2 = 1.125 + 0.015 * (sLat - 1.52) + 0.54 * max(0.0, sLat - 2.54);
            float top2 = 1.98 - 0.050 * max(0.0, sLat - 1.58) - 0.068 * max(0.0, sLat - 2.75);
            float dBot2 = sill2 - y;
            float dTop2 = y - top2;
            vec2 q2 = vec2(max(dLeft2, dRight2), max(dBot2, dTop2));
            float dPane2 = length(max(q2 + 0.10, 0.0)) + min(max(q2.x + 0.10, q2.y + 0.10), 0.0) - 0.10;

            // Only draw cockpit glazing forward of z=-22.38
            float frame = max(min(dPane1, dPane2), z + 22.38);
            glass = coverage(frame, aa);
            glassTint = glass;

            // Crisp individual anodized aluminum trim bezel (0.018..0.038m) + black elastomeric rubber seal (0..0.018m)
            float metalBezel = coverage(frame - 0.038, aa) * (1.0 - coverage(frame - 0.018, aa));
            float rubberSeal = coverage(frame - 0.018, aa) * (1.0 - glass);
            col = mix(col, vec3(0.32, 0.36, 0.42), metalBezel);
            col = mix(col, vec3(0.018, 0.022, 0.028), rubberSeal);

            if (glass > 0.005) {
              // 3D parallax interior ray-step into the Boeing 787 flight deck (glareshield, pilot seats, MFD screens, overhead)
              vec3 pNear = vLocal - vLoc * 0.58;
              vec3 pDeep = vLocal - vLoc * 1.25;
              vec3 interior = mix(vec3(0.006, 0.012, 0.020), vec3(0.014, 0.024, 0.036), smoothstep(1.06, 1.88, pNear.y));
              float glare = 1.0 - smoothstep(1.14, 1.26, pNear.y);
              interior = mix(interior, vec3(0.026, 0.031, 0.040), glare * 0.85);
              float overhead = smoothstep(1.76, 1.90, pNear.y);
              interior = mix(interior, vec3(0.010, 0.014, 0.020), overhead * 0.78);
              float seatX = abs(abs(pDeep.x) - 0.56);
              float seatY = pDeep.y - 1.38;
              float seatMask = (1.0 - smoothstep(0.14, 0.24, seatX)) * (1.0 - smoothstep(0.18, 0.30, abs(seatY)));
              interior = mix(interior, vec3(0.046, 0.054, 0.068), seatMask * 0.82);
              float mfdBand = (1.0 - smoothstep(0.04, 0.14, abs(pNear.y - 1.04))) * (1.0 - smoothstep(0.55, 0.92, abs(pNear.x)));
              vec3 mfdCol = mix(vec3(0.14, 0.64, 0.94), vec3(0.90, 0.70, 0.34), step(0.32, abs(pNear.x)));
              emit += mfdCol * mfdBand * glass * (0.065 + 0.28 * uCity);

              // Deep optical emerald/gold ITO heated-glass anti-reflective coating tint (crystal clear, never milky)
              vec3 itoTint = mix(vec3(0.005, 0.018, 0.028), vec3(0.024, 0.044, 0.040), fres);
              vec3 glassCol = mix(interior + itoTint * 0.45, itoTint, 0.22);

              // Twin parked black windshield wipers resting cleanly along lower-inner sill of front panes
              float wiperY = 1.13 + 0.075 * sLat;
              float wiper = step(dPane1, 0.005)
                * step(0.10, sLat) * step(sLat, 0.80)
                * coverage(abs(y - wiperY) - 0.020, aa);
              glassCol = mix(glassCol, vec3(0.012, 0.014, 0.018), wiper);
              col = mix(col, glassCol, glass);
              glass *= (1.0 - wiper * 0.90);
              glassTint *= (1.0 - wiper * 0.90);
            }
          } else if (z > -21.5 && z < 19.0 && x > 1.45) {
            // Passenger doors L1/L2/L3/L4 with metallic flush frame, handle recess & door window
            float doorZ = min(min(abs(z + 20.32), abs(z + 8.92)), min(abs(z - 7.52), abs(z - 17.76)));
            float doorY = y - 0.54;
            vec2 q = abs(vec2(doorZ, doorY)) - vec2(0.32, 0.84);
            float door = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.155;
            col = mix(col, vec3(0.16, 0.20, 0.26), coverage(abs(door) - 0.020, aa));
            col = mix(col, vec3(0.54, 0.58, 0.64), coverage(abs(door - 0.024) - 0.012, aa) * 0.65);
            float handle = max(abs(doorZ - 0.21) - 0.095, abs(doorY + 0.18) - 0.028);
            col = mix(col, vec3(0.28, 0.33, 0.40), coverage(handle, aa));

            // Iconic 30%-larger Boeing 787 tall oval electrochromic cabin windows with inward 3D wall reveal parallax (-vLoc)
            float cell = (z + 19.32) / 0.63;
            float winIdx = floor(cell + 0.5);
            float winX = (fract(cell + 0.5) - 0.5) * 0.63;
            float winY = y - 0.72;
            float oval = length(vec2(winX * 1.04, max(0.0, abs(winY) - 0.128))) - 0.158;
            vec2 winShift = vec2(vLoc.z, vLoc.y) * 0.045;
            float ovalInner = length(vec2((winX - winShift.x) * 1.04, max(0.0, abs(winY - winShift.y) - 0.128))) - 0.158;
            float center = z - winX;
            float clearance = min(min(abs(center + 20.32), abs(center + 8.92)),
              min(abs(center - 7.52), abs(center - 17.76)));
            float d = clearance > 0.76 && center >= -19.35 && center < 17.05 ? oval : 1.0;
            float dIn = clearance > 0.76 && center >= -19.35 && center < 17.05 ? ovalInner : 1.0;
            d = min(d, length(vec2(doorZ, doorY - 0.34)) - 0.112);
            dIn = min(dIn, length(vec2(doorZ, doorY - 0.34)) - 0.112);
            glass = coverage(d, aa);
            float reveal = glass * (1.0 - coverage(dIn, aa));
            col = mix(col, vec3(0.58, 0.62, 0.68), coverage(d - 0.034, aa) * (1.0 - coverage(d - 0.012, aa)));
            col = mix(col, vec3(0.14, 0.18, 0.23), coverage(d - 0.012, aa));
            float winRand = hash12(vec2(winIdx, sign(vLocal.x) * 3.1));
            float electroDim = smoothstep(0.15, 0.85, winRand);
            vec3 winGlass = mix(vec3(0.012, 0.028, 0.050), vec3(0.038, 0.064, 0.096), electroDim * smoothstep(-0.26, 0.26, winY));
            col = mix(col, winGlass, glass);
            col = mix(col, vec3(0.46, 0.50, 0.56), reveal * 0.72);
            float litOn = smoothstep(0.20, 0.34, winRand);
            vec3 cabGlow = mix(vec3(0.06, 0.14, 0.26), mix(vec3(1.0, 0.84, 0.56), vec3(0.95, 0.92, 0.84), step(0.76, winRand)), litOn);
            emit = cabGlow * uCity * glass * (1.0 - reveal * 0.7) * (0.14 + 0.54 * litOn);
          }

          // Luminous clearcoat PBR shading + subtle warm earth bounce under belly
          float hemiAO = 0.88 + 0.12 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
          vec3 lit = shade(col * hemiAO, n, vWorld, 1.0);
          float bellyBounce = max(-n.y, 0.0) * smoothstep(-0.04, 0.20, uSunDir.y);
          lit += col * mix(uHorizon, vec3(0.88, 0.74, 0.58), 0.38) * (0.12 * bellyBounce);
          lit += skyRefl * (0.045 + 0.18 * fres + glass * (0.055 + 0.58 * fres) + glassTint * (0.04 + 0.12 * fres));
          lit += uSunLight * (pow(ndh, 24.0) * 0.075 + pow(ndh, 150.0) * (0.24 + 0.92 * glass));
          float spill = 1.0 - smoothstep(0.5, 4.8, length(vLocal - vec3(0.0, -2.0, -22.2)));
          emit += vec3(1.0, 0.95, 0.82) * spill * uLandingGlow * uCity * 0.38;
          gl_FragColor = vec4(applyHaze(softClip(lit, 0.98), emit, vWorld), 1.0);
          return;
        }

        if (sf == 8.0 || (abs(vAnimMode - 9.0) < 0.5 && !gl_FrontFacing)) {
          vec3 lit = shade(col * (sf == 8.0 ? 0.92 : 0.48), n, vWorld, 1.0);
          gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
          return;
        }
        if (sf == 9.0) {
          float spiral = atan(vLocal.y, vLocal.x) + length(vLocal.xy) * 19.0;
          float ink = coverage(0.92 - cos(spiral), clamp(locGrad * 2.8, 0.012, 0.25));
          col = mix(col, vec3(0.84, 0.86, 0.89), ink);
          sf = 1.0;
        }
        if (sf == 7.0) {
          // KPC Triton Teal vertical stabilizer (non-mirrored L->R port/starboard sampled in uniform control flow above)
          vec4 finTex = vLocal.x >= 0.0 ? finStbd : finPort;
          vec3 finLin = pow(max(finTex.rgb, vec3(1e-5)), vec3(2.2));
          col = mix(col, finLin, finTex.a);
          sf = 0.0;
        }
        bool isNacelle = false;
        if (sf == 10.0) {
          // KPC Triton Teal GEnx-1B engine cowling & reverser sleeve (#1B363D base + diagonal #64BEC6 slash!)
          isNacelle = true;
          float nz = vLocal.z + 6.05;
          float isRev = abs(vAnimMode - 1.0) < 0.5 ? 1.0 : 0.0;
          float ezLocal = mix(nz, vLocal.z + 1.15, isRev);
          float ny = mix(vLocal.y + 2.23, vLocal.y, isRev);
          float aa = clamp(locGrad * 0.65, 0.004, 0.14);
          // Exact Concept 02 Triton Teal diagonal slash sweeping forward-bottom -> upper-mid across #1B363D cowling
          float slash = (ezLocal + 0.55) * 0.76 - ny * 0.65;
          float inTeal = coverage(abs(slash) - 0.34, aa);
          float inEdge = coverage(abs(slash + 0.39) - 0.032, aa);
          col = mix(vec3(0.011, 0.037, 0.047), vec3(0.128, 0.515, 0.565), inTeal);
          col = mix(col, vec3(0.56, 0.72, 0.75), inEdge * 0.72);
          col *= 1.0 - 0.28 * coverage(abs(ezLocal - 0.33) - 0.012, aa);
          col *= 1.0 - 0.14 * coverage(abs(ezLocal + 1.48) - 0.010, aa);
          if (isRev < 0.5 && ezLocal > -1.65 && ezLocal < -0.95 && abs(ny) < 0.30) {
            float tri = max(abs(ny) - (ezLocal + 1.55) * 0.42, ezLocal + 1.08);
            col = mix(col, vec3(0.72, 0.07, 0.06), coverage(tri, aa) * step(-1.55, ezLocal));
          }
          sf = 0.0;
        }
        if (sf == 6.0) {
          // Composite supercritical wing: linear station chord fit, brushed aluminum slats, & Concept 02 Triton Teal raked wingtips
          float x = abs(vLocal.x);
          float tMain = clamp((x - 2.2) / 24.6, 0.0, 1.0);
          float tTip = clamp((x - 26.8) / 3.25, 0.0, 1.0);
          float zLeadApprox = -7.5 + tMain * 13.18 + tTip * 4.13;
          float zTrailApprox = 4.1 + clamp((x - 5.6) / 21.2, 0.0, 1.0) * 4.47 + tTip * 1.72;
          float chordM = max(zTrailApprox - zLeadApprox, 0.4);
          float uChord = clamp((vLocal.z - zLeadApprox) / chordM, 0.0, 1.0);
          float aa = clamp(locGrad * 0.65, 0.005, 0.28);

          // Brushed aluminum/titanium leading-edge thermal anti-ice slats (front 8.5% chord)
          float leMetal = (1.0 - smoothstep(0.068, 0.095, uChord)) * smoothstep(2.8, 3.6, x) * (1.0 - smoothstep(25.2, 26.4, x));
          if (leMetal > 0.02) {
            float slatSeam = abs(fract(x / 2.65) - 0.5) * 2.65;
            vec3 metalLE = vec3(0.60, 0.64, 0.70) * (1.0 - 0.14 * coverage(slatSeam - 0.012, aa));
            col = mix(col, metalLE, leMetal);
          }

          // Concept 02 Triton Teal & Deep Teal-Navy raked wingtip accent (matching blueprint top view!)
          float tipLine = (x - 25.4) * 0.45 + (uChord - 0.45) * 1.65;
          if (x > 24.4) {
            float tipNavy = coverage(0.55 - tipLine, aa * 0.6);
            float tipTeal = coverage(0.18 - tipLine, aa * 0.6) * (1.0 - tipNavy);
            col = mix(col, vec3(0.128, 0.515, 0.565), tipTeal);
            col = mix(col, vec3(0.011, 0.037, 0.047), tipNavy);
          }

          // Subtle composite wing ribs, accurate spoiler hinge seam & metre-consistent Wing-Walk border
          float rib = abs(fract(x / 2.10) - 0.5) * 2.10;
          float dzWalk = abs(vLocal.z - (zLeadApprox + 0.36 * chordM));
          float walkOuter = max(dzWalk - 0.16 * chordM, x - 11.2);
          float walkInner = max(dzWalk - 0.145 * chordM, x - 11.0);
          float walkBorder = step(3.1, x) * step(0.0, n.y) * coverage(walkOuter, aa) * (1.0 - coverage(walkInner, aa));
          float hingeDistM = abs(vLocal.z - (zLeadApprox + 0.555 * chordM));
          float hingeLine = coverage(hingeDistM - 0.022, aa) * step(3.5, x) * step(x, 21.2);
          col *= 1.0 - 0.07 * coverage(rib - 0.010, aa) - 0.22 * hingeLine;
          col = mix(col, vec3(0.18, 0.21, 0.26), walkBorder * 0.85);
          sf = leMetal > 0.5 ? 1.0 : 0.0;
        }
        if (sf == 0.0) {
          // Wing-root fillet AO & under-wing pylon/nacelle AO (skip on nacelle/reverser sleeve to avoid seam step)
          float rootProx = isNacelle ? 0.0 : (1.0 - smoothstep(2.5, 5.8, abs(vLocal.x)))
            * smoothstep(-9.0, -5.5, vLocal.z) * (1.0 - smoothstep(4.2, 7.2, vLocal.z))
            * (1.0 - smoothstep(-1.6, 1.2, vLocal.y));
          float nacProx = isNacelle ? 0.0 : (1.0 - smoothstep(1.1, 3.2, abs(abs(vLocal.x) - 9.8)))
            * smoothstep(-7.5, -4.2, vLocal.z) * (1.0 - smoothstep(-0.2, 2.6, vLocal.z))
            * (1.0 - smoothstep(-1.8, -0.2, vLocal.y));
          float hemiAO = 0.88 + 0.12 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
          float jointAO = (1.0 - 0.16 * rootProx) * (1.0 - 0.14 * nacProx);
          col *= hemiAO * jointAO;

          vec3 lit = shade(col, n, vWorld, 1.0);
          float specBroad = pow(ndh, 22.0) * 0.085;
          float specCoat = pow(ndh, 120.0) * 0.26;
          lit += uSunLight * (specBroad + specCoat) + skyRefl * (0.04 + 0.18 * fres);
          lit = softClip(lit, 0.98);

          // Night tailfin logo floodlight cone (warms the vertical stabilizer smoothly at night)
          if (!isNacelle && vLocal.y > 1.8 && vLocal.z > 16.0) {
            float finSpot = smoothstep(1.8, 5.4, vLocal.y) * (1.0 - smoothstep(12.2, 14.3, vLocal.y));
            emit += col * (0.34 + 0.52 * finSpot) * uCity;
          }
          if (!isNacelle && uLandingGlow > 0.01 && uCity > 0.04) {
            float noseSpill = 1.0 - smoothstep(0.6, 4.5, length(vLocal - vec3(0.0, -2.0, -22.2)));
            float wingRootSpill = 1.0 - smoothstep(0.5, 4.2, length(vec3(abs(vLocal.x) - 4.2, vLocal.y + 1.15, vLocal.z + 6.8)));
            emit += vec3(1.0, 0.95, 0.82) * (noseSpill * 0.34 + wingRootSpill * 0.44) * uLandingGlow * uCity;
          }
          gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
          return;
        }

        if (sf == 1.0) {
          // Brushed aerospace titanium (GEnx intake lip, slats, exhaust) & mirror chrome oleo struts
          if (abs(vAnimMode - 4.5) < 1.0 && abs(vLocal.x) < 1.0) {
            vec2 hub = vLocal.yz / (vAnimMode < 4.5 ? 0.27 : 0.21);
            float r = length(hub);
            float arc = atan(hub.y, hub.x + 0.00001) * 8.0;
            float recess = length(vec2(r - 0.694, sin(0.5 * arc) * 0.45));
            col *= 1.0 - 0.72 * coverage(recess - 0.128, clamp(locGrad * 3.5, 0.01, 0.3));
          }
          float isChrome = vAnimMode > 1.5 && vAnimMode < 2.5 ? 1.0 : 0.0;
          vec3 lit = shade(col, n, vWorld, 1.0);
          vec3 metalTint = mix(col * 1.48 + 0.14, vec3(0.90, 0.94, 1.0), isChrome);
          float specWide = pow(ndh, 34.0) * mix(0.32, 0.48, isChrome);
          float specSharp = pow(ndh, 168.0) * mix(0.64, 0.92, isChrome);
          lit += uSunLight * (specWide + specSharp) + skyRefl * metalTint * (0.18 + 0.62 * fres);
          lit = softClip(lit, 1.06);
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

        // MAT_COCKPIT (5): sleek anti-glare matte charcoal 787 flight deck structure with warm night panel floodlighting
        vec3 lit = shade(col, n, vWorld, 1.0);
        lit += skyLight(n) * fres * 0.035 + uSunLight * pow(ndh, 28.0) * 0.035;
        if (uCity > 0.02) {
          float panelProx = smoothstep(-0.98, -0.34, vLocal.y) * (1.0 - smoothstep(-0.32, 0.12, vLocal.y));
          float domeProx = smoothstep(0.32, 0.68, vLocal.y) * (1.0 - smoothstep(0.0, 0.85, abs(vLocal.x)));
          float flood = (0.16 + 0.58 * panelProx + 0.24 * domeProx) * (0.55 + 0.45 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
          emit += col * vec3(1.18, 0.84, 0.50) * flood * uCity * 1.25;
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

  return { mat, depthMat, uniforms, liveryTex };
}

const SMOKE_COUNT = 40;

export interface AirlinerCockpitContext {
  runwayLabel?: string;
  distKm?: number | null;
  locDots?: number | null;
  gsDots?: number | null;
  navDestCode?: string | null;
  navBearingDeg?: number | null;
  navRelBearingDeg?: number | null;
  navDistKm?: number | null;
  navEtaSec?: number | null;
  navTodKm?: number | null;
  navTodActive?: boolean;
  runwayHeadingDeg?: number | null;
  glideSlopeAngleDeg?: number | null;
  windDirDeg?: number;
  windKt?: number;
  nightOverride?: boolean | null;
}

export interface PlayerAirlinerRig {
  group: THREE.Group;
  setVisible(visible: boolean): void;
  loadPhotorealGlb?(url?: string): Promise<boolean>;
  hitTestCockpitPanel?(ndcX: number, ndcY: number, camera: THREE.Camera): CockpitPanelId | null;
  update(
    state: AirlinerFlightState,
    dtSec: number,
    reducedMotion: boolean,
    scaleX?: number,
    scaleZ?: number,
    camRollDeg?: number,
    cockpitCtx?: AirlinerCockpitContext | null,
  ): void;
  dispose(): void;
}

const CABIN_WINDOW_EYE_LOCAL = new THREE.Vector3(3.55, 1.05, -11.5);
const CABIN_WINDOW_LOOK_LOCAL = new THREE.Vector3(24.5, 0.35, 20.5).normalize();

/**
 * Build the sculpted 3D Boeing 787 Dreamliner Row 12K oval cabin window surround + transparent
 * outer acrylic glass pane (lazily created ONLY when the user enters `cameraMode === 'wing'`).
 */
function buildCabinWindowGeometries(): { frame: THREE.BufferGeometry; glass: THREE.BufferGeometry } {
  const segs = 36;
  const superOval = (ang: number, rx: number, ry: number, exp = 2.6): [number, number] => {
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const p = 2 / exp;
    return [
      Math.sign(c) * Math.pow(Math.abs(c), p) * rx,
      Math.sign(s) * Math.pow(Math.abs(s), p) * ry,
    ];
  };

  // 4 concentric sculpted rings scaled cleanly past wing-camera near plane (0.62 m) at z = -1.12..-1.42 m
  // using TRUE TALL VERTICAL PORTRAIT Boeing 787 Dreamliner window proportions (rx = 0.275 < ry = 0.372, 1:1.35 tall rounded-rect!)
  const rings: Array<{ rx: number; ry: number; z: number; exp: number; col: RGB; shade: number }> = [
    { rx: 3.30, ry: 2.35, z: -1.12, exp: 4.2, col: [0.76, 0.73, 0.69], shade: 0.96 },
    { rx: 0.365, ry: 0.470, z: -1.17, exp: 3.6, col: [0.84, 0.81, 0.77], shade: 1.0 },
    { rx: 0.308, ry: 0.405, z: -1.30, exp: 3.6, col: [0.52, 0.50, 0.48], shade: 0.78 },
    { rx: 0.275, ry: 0.372, z: -1.42, exp: 3.6, col: [0.09, 0.10, 0.12], shade: 0.45 },
  ];

  const pos: number[] = [];
  const norm: number[] = [];
  const col: number[] = [];
  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    ca: RGB,
    cb: RGB,
    cc: RGB,
  ) => {
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
    const e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    norm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    col.push(ca[0], ca[1], ca[2], cb[0], cb[1], cb[2], cc[0], cc[1], cc[2]);
  };

  const ringPts = rings.map((r) => {
    const pts: Array<[number, number, number]> = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const [x, y] = superOval(a, r.rx, r.ry, r.exp);
      pts.push([x, y, r.z]);
    }
    return pts;
  });

  for (let ri = 0; ri < rings.length - 1; ri++) {
    const pA = ringPts[ri];
    const pB = ringPts[ri + 1];
    const cA = rings[ri].col;
    const cB = rings[ri + 1].col;
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      // Front-facing toward camera at (0, 0, 0) (+Z normal)
      pushTri(pA[i], pB[i], pB[j], cA, cB, cB);
      pushTri(pA[i], pB[j], pA[j], cA, cB, cA);
    }
  }

  // Iconic Boeing 787 circular electrochromic dimmer button below bottom sill (y = -0.430, z = -1.158)
  const btnSegs = 12;
  const btnCx = 0;
  const btnCy = -0.430;
  const btnZ = -1.158;
  const btnR = 0.026;
  const btnCenter: [number, number, number] = [btnCx, btnCy, btnZ + 0.008];
  const btnDark: RGB = [0.16, 0.19, 0.24];
  const btnRim: RGB = [0.42, 0.48, 0.54];
  for (let i = 0; i < btnSegs; i++) {
    const a0 = (i / btnSegs) * Math.PI * 2;
    const a1 = ((i + 1) / btnSegs) * Math.PI * 2;
    const q0: [number, number, number] = [btnCx + Math.cos(a0) * btnR, btnCy + Math.sin(a0) * btnR, btnZ];
    const q1: [number, number, number] = [btnCx + Math.cos(a1) * btnR, btnCy + Math.sin(a1) * btnR, btnZ];
    pushTri(btnCenter, q0, q1, btnDark, btnRim, btnRim);
  }

  const frame = new THREE.BufferGeometry();
  frame.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  frame.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  frame.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));

  // Recessed transparent tall portrait rounded-rectangle acrylic outer glass pane at z = -1.405
  const gPos: number[] = [];
  const gUv: number[] = [];
  const gx = 0.286;
  const gy = 0.382;
  const gz = -1.405;
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const [x0, y0] = superOval(a0, gx, gy, 3.6);
    const [x1, y1] = superOval(a1, gx, gy, 3.6);
    gPos.push(0, 0, gz, x0, y0, gz, x1, y1, gz);
    gUv.push(0, 0, x0 / gx, y0 / gy, x1 / gx, y1 / gy);
  }
  const glass = new THREE.BufferGeometry();
  glass.setAttribute('position', new THREE.Float32BufferAttribute(gPos, 3));
  glass.setAttribute('uv', new THREE.Float32BufferAttribute(gUv, 2));

  return { frame, glass };
}

function createCabinWindowMaterials(env: Env): {
  frameMat: THREE.ShaderMaterial;
  glassMat: THREE.ShaderMaterial;
} {
  const frameMat = new THREE.ShaderMaterial({
    uniforms: env,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      varying vec3 vColor, vNormal, vLocal;
      void main() {
        vColor = aColor;
        vNormal = normalize(normalMatrix * normal);
        vLocal = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying vec3 vColor, vNormal, vLocal;
      void main() {
        vec3 n = normalize(vNormal);
        float dayAmt = smoothstep(-0.08, 0.24, uSunDir.y);
        // Outside window bounce illuminating the deep bevel reveal + cozy warm passenger cabin dome light at night
        float winProx = 1.0 - smoothstep(0.45, 1.35, length(vLocal.xy * vec2(1.0, 1.35)));
        float topGrad = 0.76 + 0.28 * clamp(vLocal.y * 0.75 + 0.5, 0.0, 1.0);
        float bevelAO = mix(0.62, 1.0, smoothstep(-1.42, -1.16, vLocal.z));
        // Subtle Boeing 787 cream interior texture, contoured horizontal dado molding & vertical cabin rib seams
        float dado = 1.0 - 0.055 * exp(-pow((vLocal.y + 0.56) * 14.0, 2.0));
        float upperArch = 1.0 - 0.045 * exp(-pow((vLocal.y - 0.62) * 11.0, 2.0));
        float panelSeam = 1.0 - 0.085 * exp(-pow((abs(vLocal.x) - 0.66) * 32.0, 2.0)) * smoothstep(-1.19, -1.14, vLocal.z);
        float wallCurve = 0.88 + 0.14 * cos(clamp(vLocal.y * 1.15, -1.4, 1.4));
        vec3 dayBounce = mix(vec3(0.42, 0.48, 0.56), vec3(0.95, 0.94, 0.92), 0.55 + 0.45 * winProx) * (0.34 + 0.62 * dayAmt);
        vec3 nightCabin = vec3(0.32, 0.23, 0.14) * (0.42 + 0.58 * topGrad) * smoothstep(0.05, 0.65, uCity);
        vec3 col = vColor * (dayBounce * topGrad + nightCabin) * bevelAO * dado * upperArch * panelSeam * wallCurve * (0.76 + 0.24 * abs(n.z));
        // Faint cyan-teal LED ring glint around the lower electrochromic window dimmer button at night
        float btnDist = length(vLocal.xy - vec2(0.0, -0.430));
        float btnLed = (1.0 - smoothstep(0.018, 0.028, btnDist)) * smoothstep(0.011, 0.018, btnDist) * smoothstep(0.15, 0.7, uCity);
        col += vec3(0.24, 0.72, 0.85) * btnLed * 0.45;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  frameMat.customProgramCacheKey = () => 'airliner-cabin-window-v1';

  const glassMat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      uniform float uWetness;
      uniform float uRainIntensity;
      varying vec2 vUv;
      void main() {
        float r = length(vUv);
        float rim = smoothstep(0.62, 1.0, r);
        float dayAmt = smoothstep(-0.06, 0.24, uSunDir.y);

        // Subtle Boeing 787 electrochromic sky-blue tint near upper oval + crisp grazing rim glass reflection
        float electroTint = smoothstep(0.22, 0.96, vUv.y) * dayAmt * 0.11;
        vec3 glassCol = mix(uHorizon, uZenith, 0.55) * (0.32 + 0.55 * dayAmt);
        glassCol = mix(glassCol, vec3(0.12, 0.34, 0.62), 0.45 * electroTint * 5.0);
        // Subtle warm interior cabin reflection around the bevel corner at dusk/night
        glassCol += vec3(0.82, 0.62, 0.38) * rim * uCity * 0.24;

        float alpha = 0.018 + 0.095 * rim + electroTint;

        // Animated wind-sheared raindrop beads sliding aft across the acrylic pane during rain/wet weather
        float rainAmt = clamp(max(uWetness * 0.75, uRainIntensity), 0.0, 1.0);
        if (rainAmt > 0.06) {
          vec2 dropUv = vUv * vec2(11.0, 8.5);
          dropUv.x -= uTime * 2.4;
          vec2 cell = floor(dropUv);
          vec2 f = fract(dropUv) - 0.5;
          float rnd = hash12(cell + 13.7);
          vec2 jitter = (vec2(hash12(cell + 3.1), hash12(cell + 29.4)) - 0.5) * 0.42;
          vec2 d = (f - jitter) * vec2(0.72, 1.35);
          float bead = (1.0 - smoothstep(0.05, 0.22, length(d))) * step(0.42, rnd);
          float tail = (1.0 - smoothstep(0.02, 0.10, abs(d.y))) * smoothstep(0.0, 0.38, -d.x) * (1.0 - smoothstep(0.32, 0.55, -d.x)) * step(0.55, rnd);
          float drop = clamp(bead + tail * 0.55, 0.0, 1.0) * rainAmt;
          vec3 dropCol = mix(vec3(0.72, 0.78, 0.86), vec3(0.95, 0.90, 0.82), uCity * 0.65);
          glassCol = mix(glassCol, dropCol, drop * 0.85);
          alpha = clamp(alpha + drop * 0.34, 0.0, 0.65);
        }

        gl_FragColor = vec4(glassCol, alpha);
      }
    `,
  });
  glassMat.customProgramCacheKey = () => 'airliner-cabin-glass-v1';

  return { frameMat, glassMat };
}

/**
 * Tiny 6x32x32 procedural aviation sky-horizon-ground reflection CubeTexture (DataTexture faces)
 * so MeshStandardMaterial chrome intake lips, 4-pane cockpit glass, and glossy composite paint catch
 * clean neutral sky/horizon reflections even when scene.environment is null for terrain performance.
 * Note: Three.js PMREMGenerator compiles this cubemap on first use and frees its CubeUV RT on dispose().
 */
export function createAirlinerSkyReflectionCube(): THREE.CubeTexture {
  const size = 32;
  const faceDirs: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
  ][] = [
    [[1, 0, 0], [0, 0, -1], [0, -1, 0]],  // +X
    [[-1, 0, 0], [0, 0, 1], [0, -1, 0]],  // -X
    [[0, 1, 0], [1, 0, 0], [0, 0, 1]],    // +Y
    [[0, -1, 0], [1, 0, 0], [0, 0, -1]],  // -Y
    [[0, 0, 1], [1, 0, 0], [0, -1, 0]],   // +Z
    [[0, 0, -1], [-1, 0, 0], [0, -1, 0]], // -Z
  ];
  const faces: THREE.DataTexture[] = [];
  for (let f = 0; f < 6; f++) {
    const [fwd, right, down] = faceDirs[f];
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      const v = ((y + 0.5) / size) * 2 - 1;
      for (let x = 0; x < size; x++) {
        const u = ((x + 0.5) / size) * 2 - 1;
        let dx = fwd[0] + right[0] * u + down[0] * v;
        let dy = fwd[1] + right[1] * u + down[1] * v;
        let dz = fwd[2] + right[2] * u + down[2] * v;
        const len = Math.hypot(dx, dy, dz) || 1;
        dx /= len; dy /= len; dz /= len;
        let r: number, g: number, b: number;
        if (dy >= 0) {
          // Neutral luminous aviation sky dome (no hardcoded midday sun hotspot that clashes at sunset/night)
          const t = Math.pow(dy, 0.55);
          r = 216 + (112 - 216) * t;
          g = 226 + (154 - 226) * t;
          b = 238 + (208 - 238) * t;
        } else {
          const t = Math.pow(-dy, 0.58);
          r = 186 + (46 - 186) * t;
          g = 196 + (56 - 196) * t;
          b = 208 + (68 - 208) * t;
        }
        const idx = (y * size + x) * 4;
        data[idx] = clamp(Math.round(r), 0, 255);
        data[idx + 1] = clamp(Math.round(g), 0, 255);
        data[idx + 2] = clamp(Math.round(b), 0, 255);
        data[idx + 3] = 255;
      }
    }
    const faceTex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    faceTex.colorSpace = THREE.SRGBColorSpace;
    faceTex.needsUpdate = true;
    faces.push(faceTex);
  }
  const cube = new THREE.CubeTexture(faces as unknown as HTMLImageElement[]);
  cube.colorSpace = THREE.SRGBColorSpace;
  cube.generateMipmaps = true;
  cube.minFilter = THREE.LinearMipmapLinearFilter;
  cube.magFilter = THREE.LinearFilter;
  cube.needsUpdate = true;
  return cube;
}

const RUDDER_HINGE_AXIS = new THREE.Vector3(0, 0.78, 0.625).normalize();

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
  const { mat, depthMat, uniforms, liveryTex } = createAirlinerMaterials(env);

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

  // 6. 3D Boeing 787-8 flight deck interior + live panoramic displays / MCP / KPC EFB (visible ONLY in cockpit mode, 2 draw calls)
  const cockpitGroup = new THREE.Group();
  cockpitGroup.name = 'airliner-cockpit';
  cockpitGroup.rotation.order = 'YXZ';
  cockpitGroup.position.set(0, 2.35, -24.2);
  cockpitGroup.visible = false;
  const cockpitGeo = buildCockpitFrameGeometry();
  const cockpitScreensGeo = buildCockpitScreensGeometry();
  geometries.push(cockpitGeo, cockpitScreensGeo);
  const cockpitMesh = new THREE.Mesh(cockpitGeo, mat);
  cockpitMesh.name = 'airliner-cockpit-frame';
  cockpitMesh.frustumCulled = false;
  cockpitGroup.add(cockpitMesh);

  const cockpitPlaceholderTex = new THREE.DataTexture(new Uint8Array([10, 16, 24, 255]), 1, 1);
  cockpitPlaceholderTex.needsUpdate = true;
  let cockpitCanvasTex: THREE.CanvasTexture | null = null;
  let cockpitCanvasCtx: CanvasRenderingContext2D | null = null;
  let cockpitScreenAccum = 1.0;
  let lastCockpitNight = false;
  let lastCockpitSig = '';
  const cockpitDrawExtra: AirlinerCockpitContext & { nightMode: boolean } = { nightMode: false };

  const cockpitScreenMat = new THREE.ShaderMaterial({
    uniforms: { uCity: env.uCity, uScreenTex: { value: cockpitPlaceholderTex as THREE.Texture } },
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uCity;
      uniform sampler2D uScreenTex;
      varying vec2 vUv;
      void main() {
        vec3 srgb = texture2D(uScreenTex, vUv).rgb;
        vec3 lin = pow(max(srgb, vec3(1e-5)), vec3(2.2));
        // Auto-dim luminous glass avionics slightly at night for crisp readability without bloom glare
        float gain = mix(0.88, 0.68, clamp(uCity, 0.0, 1.0));
        gl_FragColor = vec4(lin * gain, 1.0);
      }
    `,
  });
  cockpitScreenMat.customProgramCacheKey = () => 'airliner-cockpit-screens-v1';
  const cockpitScreensMesh = new THREE.Mesh(cockpitScreensGeo, cockpitScreenMat);
  cockpitScreensMesh.name = 'airliner-cockpit-screens';
  cockpitScreensMesh.frustumCulled = false;
  cockpitGroup.add(cockpitScreensMesh);
  root.add(cockpitGroup);

  // Precomputed inverse transforms + reusable scratch objects for 0-allocation analytical cockpit panel hit-testing
  const cockpitPanelInvMats = COCKPIT_PANELS.map((p) =>
    new THREE.Matrix4()
      .makeTranslation(p.cx, p.cy, p.cz)
      .multiply(new THREE.Matrix4().makeRotationY(p.rotY))
      .multiply(new THREE.Matrix4().makeRotationX(p.rotX))
      .invert(),
  );
  const pickRay = new THREE.Raycaster();
  const pickNdc = new THREE.Vector2();
  const pickInvCockpit = new THREE.Matrix4();
  const pickLocalOrig = new THREE.Vector3();
  const pickLocalDir = new THREE.Vector3();
  const pickPanelOrig = new THREE.Vector3();
  const pickPanelDir = new THREE.Vector3();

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
        // Intense core + crisp 4-point optical star-burst lens diffraction flare (SkyHaul wingtip sparkle!)
        float core = exp(-r2 * 28.0);
        float halo = 0.34 * exp(-r2 * 6.0);
        float starH = exp(-abs(d.y) * 34.0) * exp(-abs(d.x) * 6.2);
        float starV = exp(-abs(d.x) * 34.0) * exp(-abs(d.y) * 6.2);
        float star = (starH + starV) * 0.52 * (1.0 - smoothstep(0.14, 0.25, r2));
        vec3 col = vColor * (core * 1.65 + halo + star);
        gl_FragColor = vec4(col, vAlpha);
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
  const proceduralExteriorMeshes: THREE.Object3D[] = [
    airframeMesh,
    ...fans.map((f) => f.mesh),
    ...reversers.map((r) => r.mesh),
    flapsMesh,
    spoilersMesh,
    aileronsMesh,
    tailCtrlMesh,
    gearDoorsMesh,
  ];
  let glbGroup: THREE.Group | null = null;
  const glbFanLNodes: THREE.Object3D[] = [];
  const glbFanRNodes: THREE.Object3D[] = [];
  const glbRudderNodes: THREE.Object3D[] = [];
  let glbFuselageMat: THREE.MeshStandardMaterial | null = null;
  let glbSkyCube: THREE.CubeTexture | null = null;
  const glbMaterials: THREE.MeshStandardMaterial[] = [];
  const glbGeometries: THREE.BufferGeometry[] = [];
  const glbTextures: THREE.Texture[] = [];
  let glbAbort: AbortController | null = null;
  let glbLoadPromise: Promise<boolean> | null = null;
  let glbReady = false;
  let glbCockpitLayerHidden = false;
  let cabinWindowGroup: THREE.Group | null = null;
  let cabinWindowFrameGeo: THREE.BufferGeometry | null = null;
  let cabinWindowGlassGeo: THREE.BufferGeometry | null = null;
  let cabinWindowFrameMat: THREE.ShaderMaterial | null = null;
  let cabinWindowGlassMat: THREE.ShaderMaterial | null = null;
  let disposed = false;

  const ensureCabinWindowGroup = (): THREE.Group => {
    if (cabinWindowGroup) return cabinWindowGroup;
    const grp = new THREE.Group();
    grp.name = 'airliner-cabin-window';
    grp.position.copy(CABIN_WINDOW_EYE_LOCAL);
    // Align group's -Z axis strictly along the Row 12K wing-seat look vector so the sculpted oval window
    // frames the GEnx-1B engine & flexing wing directly 0.62 m in front of the passenger eye.
    const fwd = CABIN_WINDOW_LOOK_LOCAL;
    const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
    const up = new THREE.Vector3().crossVectors(right, fwd).normalize();
    const basis = new THREE.Matrix4().makeBasis(right, up, fwd.clone().negate());
    grp.quaternion.setFromRotationMatrix(basis);

    const geos = buildCabinWindowGeometries();
    const mats = createCabinWindowMaterials(env);
    cabinWindowFrameGeo = geos.frame;
    cabinWindowGlassGeo = geos.glass;
    cabinWindowFrameMat = mats.frameMat;
    cabinWindowGlassMat = mats.glassMat;

    const frameMesh = new THREE.Mesh(geos.frame, mats.frameMat);
    frameMesh.name = 'airliner-cabin-window-frame';
    frameMesh.frustumCulled = false;
    frameMesh.renderOrder = 26;
    grp.add(frameMesh);

    const glassMesh = new THREE.Mesh(geos.glass, mats.glassMat);
    glassMesh.name = 'airliner-cabin-window-glass';
    glassMesh.frustumCulled = false;
    glassMesh.renderOrder = 27;
    grp.add(glassMesh);

    planeRoot.add(grp);
    cabinWindowGroup = grp;
    return grp;
  };

  const closeTextureImage = (tex: THREE.Texture) => {
    const img = tex.image as { close?: () => void } | null | undefined;
    if (img && typeof img.close === 'function') {
      try { img.close(); } catch { /* ignore already-closed ImageBitmap */ }
    }
  };

  const disposeGlbResources = (sceneObj?: THREE.Object3D | null) => {
    const geos = new Set<THREE.BufferGeometry>(glbGeometries);
    const mats = new Set<THREE.Material>(glbMaterials);
    const texs = new Set<THREE.Texture>(glbTextures);
    if (sceneObj) {
      sceneObj.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          if (obj.geometry) geos.add(obj.geometry);
          const list = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of list) {
            if (!m) continue;
            mats.add(m);
            for (const val of Object.values(m)) {
              if (val instanceof THREE.Texture && val !== glbSkyCube) texs.add(val);
            }
          }
        }
      });
    }
    for (const g of geos) g.dispose();
    for (const t of texs) {
      closeTextureImage(t);
      t.dispose();
    }
    for (const m of mats) m.dispose();
    glbGeometries.length = 0;
    glbTextures.length = 0;
    glbMaterials.length = 0;
    glbFanLNodes.length = 0;
    glbFanRNodes.length = 0;
    glbRudderNodes.length = 0;
    glbFuselageMat = null;
    if (glbGroup && glbGroup.parent) glbGroup.parent.remove(glbGroup);
    glbGroup = null;
    glbReady = false;
    glbCockpitLayerHidden = false;
    if (glbSkyCube) {
      const imgs = glbSkyCube.image as unknown as THREE.DataTexture[] | undefined;
      if (Array.isArray(imgs)) {
        for (const f of imgs) {
          if (f && typeof f.dispose === 'function') f.dispose();
        }
      }
      glbSkyCube.dispose();
      glbSkyCube = null;
    }
  };

  const lightLocalCoordsProcedural: readonly [number, number, number, boolean][] = [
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
  // Exact world-measured coordinates matching public/models/b787-8-kpc.glb (60.12 m wingspan)
  const lightLocalCoordsGlb: readonly [number, number, number, boolean][] = [
    [-30.04, 2.93, 12.05, false], // 0: Port red wingtip
    [30.04, 2.93, 12.05, false],  // 1: Starboard green wingtip
    [-30.08, 2.96, 12.25, false], // 2: Port strobe
    [30.08, 2.96, 12.25, false],  // 3: Starboard strobe
    [0, 2.74, -22.28, false],     // 4: Top red beacon
    [0, -2.96, -7.47, false],     // 5: Belly red beacon
    [0, -3.05, -21.4, false],     // 6: Nose gear landing light
    [0, 0.92, 29.65, false],      // 7: Tail white strobe/nav
    [-3.35, -1.18, -8.50, false], // 8: Port wing-root landing light
    [3.35, -1.18, -8.50, false],  // 9: Starboard wing-root landing light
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
    const intensity = smooth01(sinkMps, 0.5, 4.2);
    const count = 10 + Math.round(intensity * 6);
    const yawRad = state.yawDeg * RAD;
    const rightX = Math.cos(yawRad);
    const rightZ = Math.sin(yawRad);
    for (let burst = 0; burst < count; burst++) {
      const side = burst % 2 === 0 ? -1 : 1;
      const zOff = 1.55 + ((burst % 4) - 1.5) * 0.52;
      const lateralV = side * (1.8 + (burst % 3) * 0.65 + intensity * 1.1);
      emitPuff(
        state,
        sx,
        sy,
        side * 4.85,
        -3.95,
        zOff,
        rightX * lateralV,
        1.85 + (burst % 3) * 0.62 + intensity * 0.95,
        rightZ * lateralV,
        0.14,
        1.75 + (burst % 3) * 0.34 + intensity * 0.42,
        2.9 + intensity * 1.35,
        9.0 + intensity * 4.2,
        0,
      );
    }
  };

  const spawnNoseTouchdownSmoke = (state: AirlinerFlightState, sx: number, sy: number) => {
    planeRoot.updateMatrix();
    const yawRad = state.yawDeg * RAD;
    const rightX = Math.cos(yawRad);
    const rightZ = Math.sin(yawRad);
    for (let i = 0; i < 4; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const lateralV = side * (1.2 + i * 0.3);
      emitPuff(
        state,
        sx,
        sy,
        side * 0.42,
        -4.02,
        -21.2 + (i - 1.5) * 0.25,
        rightX * lateralV,
        1.25 + (i % 2) * 0.45,
        rightZ * lateralV,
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
    loadPhotorealGlb(url = '/models/b787-8-kpc.glb') {
      if (glbReady) return Promise.resolve(true);
      if (disposed || typeof fetch !== 'function') return Promise.resolve(false);
      glbLoadPromise ??= (async () => {
        const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
        glbAbort = ac;
        try {
          const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
            import('three/addons/loaders/GLTFLoader.js'),
            import('three/addons/libs/meshopt_decoder.module.js'),
          ]);
          if (disposed || ac?.signal.aborted) return false;
          const resp = await fetch(url, ac ? { signal: ac.signal } : undefined);
          if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
          const bytes = await resp.arrayBuffer();
          if (disposed || ac?.signal.aborted) return false;
          const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
          const gltf = await loader.parseAsync(bytes, THREE.LoaderUtils.extractUrlBase(url));
          if (disposed || ac?.signal.aborted) {
            disposeGlbResources(gltf.scene);
            return false;
          }

          const skyCube = createAirlinerSkyReflectionCube();
          glbSkyCube = skyCube;
          const seenMats = new Set<THREE.MeshStandardMaterial>();
          const seenGeos = new Set<THREE.BufferGeometry>();
          const seenTex = new Set<THREE.Texture>();
          const brightPaintMats = new Set(['KPC_Fuselage', 'KPC_WhitePaint', 'KPC_BellyFairing', 'KPC_WingComposite']);
          const glossyPaintMats = new Set(['KPC_Fuselage', 'KPC_WhitePaint', 'KPC_Tail', 'KPC_EngineCowling']);
          const kpcCloudGrid = (1 / (96 * WEATHER_SCALE)).toFixed(7);
          const kpcWeatherScale = WEATHER_SCALE.toFixed(7);

          const applyLiveSceneryClearcoat = (
            matStd: THREE.MeshStandardMaterial,
            coatStrength: number,
            coatRough: number,
            cacheKey: string,
          ) => {
            matStd.customProgramCacheKey = () => `airliner-glb-scenery-coat-v1:${cacheKey}`;
            matStd.onBeforeCompile = (shader) => {
              shader.uniforms.uSunDir = env.uSunDir;
              shader.uniforms.uZenith = env.uZenith;
              shader.uniforms.uMid = env.uMid;
              shader.uniforms.uHorizon = env.uHorizon;
              shader.uniforms.uSunLight = env.uSunLight;
              shader.uniforms.uCloudLight = env.uCloudLight;
              shader.uniforms.uMoonLight = env.uMoonLight;
              shader.uniforms.uCity = env.uCity;
              shader.uniforms.uSnow = env.uSnow;
              shader.uniforms.uCloudShadowColumns = env.uCloudShadowColumns;
              shader.uniforms.uCloudShadowAnchor = env.uCloudShadowAnchor;
              shader.uniforms.uCloudShadowEye = env.uCloudShadowEye;
              shader.uniforms.uCloudShadowReady = env.uCloudShadowReady;
              shader.uniforms.uCloudShadowCover = env.uCloudShadowCover;
              shader.uniforms.uCloudShadowClear = env.uCloudShadowClear;
              shader.uniforms.uCloudShadowStyle = env.uCloudShadowStyle;
              shader.uniforms.uCloudShadowBase = env.uCloudShadowBase;
              shader.uniforms.uCloudShadowTop = env.uCloudShadowTop;
              shader.uniforms.uCloudShadowWind = env.uCloudShadowWind;
              shader.uniforms.uCloudShadowOffset = env.uCloudShadowOffset;
              shader.uniforms.uCloudShadowSun = env.uCloudShadowSun;
              shader.uniforms.uKpcCoatStrength = { value: coatStrength };
              shader.uniforms.uKpcCoatRough = { value: coatRough };

              shader.vertexShader = shader.vertexShader
                .replace(
                  '#include <common>',
                  `#include <common>
varying vec3 vKpcWorldPos;
varying vec3 vKpcWorldNormal;
varying vec3 vKpcLocalPos;`,
                )
                .replace(
                  '#include <project_vertex>',
                  `#include <project_vertex>
vec4 kpcWorldPos4 = modelMatrix * vec4(transformed, 1.0);
vKpcWorldPos = kpcWorldPos4.xyz;
vKpcWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
vKpcLocalPos = transformed;`,
                );

              shader.fragmentShader = shader.fragmentShader
                .replace(
                  '#include <common>',
                  `#include <common>
varying vec3 vKpcWorldPos;
varying vec3 vKpcWorldNormal;
varying vec3 vKpcLocalPos;
uniform vec3 uSunDir;
uniform vec3 uZenith;
uniform vec3 uMid;
uniform vec3 uHorizon;
uniform vec3 uSunLight;
uniform vec3 uCloudLight;
uniform vec3 uMoonLight;
uniform float uCity;
uniform float uSnow;
uniform sampler2D uCloudShadowColumns;
uniform vec2 uCloudShadowAnchor;
uniform vec2 uCloudShadowEye;
uniform float uCloudShadowReady;
uniform float uCloudShadowCover;
uniform float uCloudShadowClear;
uniform float uCloudShadowStyle;
uniform float uCloudShadowBase;
uniform float uCloudShadowTop;
uniform vec2 uCloudShadowWind;
uniform vec2 uCloudShadowOffset;
uniform vec3 uCloudShadowSun;
uniform float uKpcCoatStrength;
uniform float uKpcCoatRough;

float kpcHash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float kpcVnoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3. - 2. * f);
  return mix(mix(kpcHash12(i), kpcHash12(i + vec2(1., 0.)), u.x), mix(kpcHash12(i + vec2(0., 1.)), kpcHash12(i + vec2(1., 1.)), u.x), u.y);
}
vec3 kpcCloudCol(vec2 p){
  vec2 local = p * ${kpcCloudGrid} - uCloudShadowAnchor;
  float r = max(abs(local.x), abs(local.y));
  float edge = uCloudShadowReady > .5 ? smoothstep(464., 510., r) : 1.;
  vec3 baked = vec3(0.);
  if (edge < 1.) {
    vec2 fromEye = abs(local - uCloudShadowEye);
    float farW = smoothstep(128., 148., max(fromEye.x, fromEye.y));
    vec2 uvScale = vec2(1. / 2048., 1. / 1024.);
    vec3 nearCol = farW < 1. ? textureLod(uCloudShadowColumns, clamp((3. * local + 512.) * uvScale, vec2(.00025, .0005), vec2(.49975, .9995)), 0.).rgb : vec3(0.);
    baked = farW <= 0. ? nearCol : mix(nearCol, textureLod(uCloudShadowColumns, clamp((local + vec2(1536., 512.)) * uvScale, vec2(.50025, .0005), vec2(.99975, .9995)), 0.).rgb, farW);
  }
  if (edge <= 0.) return baked;
  float n = kpcVnoise(p * 3.8 + 5.5) * .65 + kpcVnoise(p * 9.5 - 2.2) * .35;
  float th = 1. - uCloudShadowCover * .95 + uCloudShadowClear * .25;
  float c = clamp((n - th) / max(1. - th, .05), 0., 1.);
  vec3 fb = c > 0. ? vec3(.25 + .75 * sqrt(c), smoothstep(0., .45, c), 0.) : vec3(0.);
  return mix(baked, fb, edge);
}
vec3 kpcSceneryRefl(vec3 refl, vec3 wp, float rough){
  float h = max(refl.y, 0.);
  vec3 upper = mix(uHorizon, uMid, smoothstep(0., .24, h));
  upper = mix(upper, uZenith, smoothstep(.16, .68, h));
  float dayEnv = smoothstep(-.08, .22, uSunDir.y);
  // Keep reflected daytime sky vibrant azure so glossy white fuselage mirrors crisp blue sky & pure white clouds
  float upLuma = dot(upper, vec3(.2126, .7152, .0722));
  upper = max(mix(vec3(upLuma), upper, 1. + .24 * dayEnv * (1. - uCity)), vec3(0.));
  if (refl.y > .006 && uCloudShadowCover > .02) {
    float yCloud = mix(uCloudShadowBase, uCloudShadowTop, .38);
    float tC = min(max(yCloud - wp.y, 140.) / max(refl.y, .032), 72000.);
    vec2 pC = (wp.xz + refl.xz * tC) * ${kpcWeatherScale} - uCloudShadowWind + uCloudShadowOffset;
    vec3 col = kpcCloudCol(pC);
    float billow = mix(.5, kpcVnoise(pC * 12. + 3.1) * .56 + kpcVnoise(pC * 30. - 7.4) * .28 + kpcVnoise(pC * 64. + 1.9) * .16, 1. - smoothstep(.10, .74, rough) * .60);
    float cCov = clamp(smoothstep(.09, .64, col.g * smoothstep(.02, .44, col.r) * (.68 + .66 * billow)), 0., 1.);
    if (cCov > .004) {
      vec2 sStep = clamp(uCloudShadowSun.xz * (.020 / max(uCloudShadowSun.y, .22)), vec2(-.048), vec2(.048));
      vec3 cSun = kpcCloudCol(pC + sStep);
      float sOcc = clamp(cSun.g * smoothstep(.04, .56, cSun.r), 0., 1.);
      float sLit = clamp((1. - sOcc * .60) * (.46 + .58 * billow), 0., 1.4);
      vec3 cCrest = mix(uHorizon * 1.05, uCloudLight * 2.15, .74 + .26 * dayEnv);
      vec3 cBelly = mix(uHorizon, mix(uMid, uZenith, .35), .48) * mix(.58, .88, dayEnv) * vec3(.84, .92, 1.08);
      vec3 cCol = mix(cBelly, cCrest, smoothstep(.14, .80, sLit));
      vec3 nCol = mix(uHorizon * .42, uZenith * .65, .35) + uMoonLight * .18;
      cCol = mix(cCol, nCol, smoothstep(.10, .82, uCity));
      cCol = mix(cCol, mix(uHorizon, upper, .38), smoothstep(30000., 72000., tC) * .28);
      upper = mix(upper, cCol, cCov * smoothstep(.003, .048, refl.y) * .96);
    }
  }
  // Deep saturated marine ocean & dark coastal shoreline wrap around the lower glossy fuselage flanks & engine cowlings
  float lowSunEnv = (1. - smoothstep(.03, .34, uSunDir.y)) * smoothstep(-.04, .02, uSunDir.y);
  float seaShimmer = .84 + .32 * kpcVnoise(refl.xz * 26. + wp.xz * .003);
  vec3 seaGround = mix(vec3(.006, .034, .052), vec3(.018, .056, .072), .18 + .14 * uSnow) * seaShimmer;
  vec3 lower = mix(seaGround, vec3(.036, .074, .098), smoothstep(-.52, -.02, refl.y)) * (.24 + .76 * dayEnv)
    + vec3(.52, .32, .14) * uCity * smoothstep(-.68, -.02, refl.y);
  // Razor-sharp dark horizon shoreline silhouette right below a crisp luminous horizon rim (signature cylindrical fuselage mirror wrap!)
  float shoreBand = exp(-pow((refl.y + .014) * 38.0, 2.0)) * (.35 + .65 * dayEnv);
  float horizRim = exp(-pow((refl.y - .022) * 30.0, 2.0));
  vec3 blended = mix(lower, upper, smoothstep(-.012, .032, refl.y));
  blended = mix(blended, vec3(.012, .024, .036) * (.25 + .75 * dayEnv), shoreBand * .74);
  return blended + uHorizon * horizRim * (.36 + .28 * lowSunEnv) * (.32 + .68 * dayEnv);
}`,
                )
                .replace(
                  '#include <opaque_fragment>',
                  `{
  vec3 kN = normalize(vKpcWorldNormal);
  vec3 kV = normalize(cameraPosition - vKpcWorldPos);
  float kNdv = clamp(dot(kN, kV), 0.0, 1.0);
  vec3 kR = reflect(-kV, kN);
  float kDayBright = smoothstep(0.06, 0.26, uSunDir.y) * (1.0 - uCity);
  // Restore crisp pure aviation white on bright composite fuselage/wings without tripping daytime bloom (threshold 1.05)
  float kWhitePaint = smoothstep(0.28, 0.52, min(diffuseColor.r, min(diffuseColor.g, diffuseColor.b)));
  outgoingLight *= mix(1.0, 1.44, kWhitePaint * (0.35 + 0.65 * kDayBright));

  // Crisp aerospace panel seams, flap/spoiler hinge grooves & strong cylindrical lower-belly/flank volumetric shadow weight
  float kPanelU = abs(fract(vKpcLocalPos.z * 0.28) - 0.5);
  float kPanelV = abs(fract(vKpcLocalPos.x * 0.36) - 0.5);
  float kSeam = (1.0 - smoothstep(0.008, 0.028, min(kPanelU, kPanelV))) * 0.075 * kWhitePaint;
  float kPanelVar = (kpcVnoise(floor(vKpcLocalPos.xz * 0.32)) - 0.5) * 0.048 * kWhitePaint;
  float kBellyWeight = mix(0.48, 1.04, smoothstep(-0.30, 0.56, kN.y));
  outgoingLight *= (1.0 - kSeam + kPanelVar) * kBellyWeight;

  // Mirror-sharp lacquered aviation clearcoat: pure sunlit sky/cloud mirror sheen on dorsal spine + deep marine ocean/horizon wrap on flanks!
  float kFres = (0.16 + 0.80 * pow(max(1.0 - kNdv, 1e-4), 2.3)) * uKpcCoatStrength;
  vec3 kEnv = kpcSceneryRefl(kR, vKpcWorldPos, uKpcCoatRough);
  vec3 kH = normalize(uSunDir + kV);
  float kNdh = max(dot(kN, kH), 0.0);
  float kSunDay = smoothstep(-0.04, 0.16, uSunDir.y);
  float kSpecTight = pow(kNdh, mix(240.0, 80.0, uKpcCoatRough)) * 0.42;
  float kSpecBroad = pow(kNdh, mix(48.0, 24.0, uKpcCoatRough)) * 0.12;
  float kSpec = (kSpecTight + kSpecBroad) * kSunDay * uKpcCoatStrength;
  // Strong dark-ocean/horizon clearcoat wrap on curved flanks while dorsal crown reflects crisp sunlit sky/cloud highlight
  float kFlankWrap = 1.0 - smoothstep(0.32, 0.80, kN.y);
  float kReflMix = clamp(kFres * mix(0.50, 0.88, kFlankWrap), 0.0, 0.88);
  outgoingLight = mix(outgoingLight, kEnv, kReflMix) + uSunLight * kSpec;

  // Strictly bloom-safe AgX shoulder (ceiling 1.02 linear, strictly below post.bloom.threshold=1.05 -> 0% halo + pure white top!)
  float kLuma = dot(outgoingLight, vec3(0.2126, 0.7152, 0.0722));
  float kKnee = mix(0.76, 0.93, kDayBright);
  float kHead = mix(0.08, 0.09, kDayBright);
  if (kLuma > kKnee) {
    float kSoft = kKnee + (kHead * (kLuma - kKnee)) / (kHead + (kLuma - kKnee));
    outgoingLight *= kSoft / max(kLuma, 1e-4);
  }
}
#include <opaque_fragment>`,
                );
            };
          };

          const container = new THREE.Group();
          container.name = 'airliner-glb-kpc';
          container.add(gltf.scene);

          const hasAncestorPrefix = (obj: THREE.Object3D, prefix: string): boolean => {
            let p = obj.parent;
            while (p && p !== container) {
              if (p.name.startsWith(prefix)) return true;
              p = p.parent;
            }
            return false;
          };

          const hideInCockpit = cockpitGroup.visible;
          container.traverse((obj) => {
            if (obj.name.startsWith('EngineFanL') && !hasAncestorPrefix(obj, 'EngineFanL')) glbFanLNodes.push(obj);
            else if (obj.name.startsWith('EngineFanR') && !hasAncestorPrefix(obj, 'EngineFanR')) glbFanRNodes.push(obj);
            else if (obj.name.startsWith('TailRudder') && !hasAncestorPrefix(obj, 'TailRudder')) glbRudderNodes.push(obj);

            if (obj instanceof THREE.Mesh) {
              obj.frustumCulled = false;
              obj.castShadow = true;
              obj.receiveShadow = true;
              obj.layers.enable(SHADOW_LAYER);
              if (hideInCockpit) obj.layers.disable(0);
              if (obj.geometry && !seenGeos.has(obj.geometry)) {
                seenGeos.add(obj.geometry);
                glbGeometries.push(obj.geometry);
              }
              const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
              for (const m of mats) {
                if (m instanceof THREE.MeshStandardMaterial && !seenMats.has(m)) {
                  seenMats.add(m);
                  // Calibrate bright composite paint albedo & roughness to landmarkLights (sun=2.6, sky=1.65)
                  // so midday white fuselage stays crisp below post.bloom.threshold (1.05 HDR) with zero white halo.
                  if (brightPaintMats.has(m.name)) {
                    m.color.multiplyScalar(0.66);
                    m.roughness = glossyPaintMats.has(m.name) ? Math.max(m.roughness, 0.20) : Math.max(m.roughness, 0.28);
                    m.metalness = Math.min(m.metalness, 0.04);
                  }
                  m.envMap = skyCube;
                  const isReflective = m.name === 'KPC_PolishedMetal' || m.name === 'KPC_CockpitGlass' || m.name === 'KPC_Exhaust';
                  m.envMapIntensity = isReflective ? 0.96 : 0.38;
                  if (isReflective) {
                    applyLiveSceneryClearcoat(m, 0.96, 0.06, 'metal-glass');
                  } else if (glossyPaintMats.has(m.name)) {
                    applyLiveSceneryClearcoat(m, 0.90, 0.11, 'gloss-paint');
                  } else if (brightPaintMats.has(m.name)) {
                    applyLiveSceneryClearcoat(m, 0.66, 0.18, 'wing-belly');
                  }
                  m.needsUpdate = true;
                  glbMaterials.push(m);
                  if (m.name === 'KPC_Fuselage') glbFuselageMat = m;
                  for (const val of Object.values(m)) {
                    if (val instanceof THREE.Texture && val !== skyCube && !seenTex.has(val)) {
                      seenTex.add(val);
                      glbTextures.push(val);
                    }
                  }
                }
              }
            }
          });

          glbGroup = container;
          glbCockpitLayerHidden = hideInCockpit;
          glbReady = true;
          glbAbort = null;
          planeRoot.add(container);
          for (const pm of proceduralExteriorMeshes) pm.visible = false;
          return true;
        } catch (err) {
          glbAbort = null;
          glbLoadPromise = null;
          if (!disposed) {
            console.warn('Photoreal B787-8 GLB unavailable, keeping procedural exterior', err);
          }
          return false;
        }
      })();
      return glbLoadPromise;
    },
    hitTestCockpitPanel(ndcX: number, ndcY: number, camera: THREE.Camera): CockpitPanelId | null {
      if (!root.visible || !cockpitGroup.visible) return null;
      if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null;
      root.updateMatrixWorld(true);
      pickInvCockpit.copy(cockpitGroup.matrixWorld).invert();
      pickNdc.set(ndcX, ndcY);
      pickRay.setFromCamera(pickNdc, camera);
      pickLocalOrig.copy(pickRay.ray.origin).applyMatrix4(pickInvCockpit);
      pickLocalDir.copy(pickRay.ray.direction).transformDirection(pickInvCockpit);

      let bestId: CockpitPanelId | null = null;
      let bestT = Infinity;
      for (let i = 0; i < COCKPIT_PANELS.length; i++) {
        const panel = COCKPIT_PANELS[i];
        const invMat = cockpitPanelInvMats[i];
        pickPanelOrig.copy(pickLocalOrig).applyMatrix4(invMat);
        pickPanelDir.copy(pickLocalDir).transformDirection(invMat);
        // Front-face only: display quads face +Z in panel-local space so incoming rays must have dir.z < 0
        if (pickPanelDir.z >= -1e-6) continue;
        const t = -pickPanelOrig.z / pickPanelDir.z;
        if (t <= 0.05 || t >= bestT) continue;
        const hx = pickPanelOrig.x + pickPanelDir.x * t;
        const hy = pickPanelOrig.y + pickPanelDir.y * t;
        if (Math.abs(hx) <= panel.w * 0.5 && Math.abs(hy) <= panel.h * 0.5) {
          bestT = t;
          bestId = panel.id;
        }
      }
      return bestId;
    },
    update(state, dtSec, reducedMotion, scaleX, scaleZ, camRollDeg, cockpitCtx) {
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
      const engFlexY = glbReady ? 0 : wingFlexDisp(ENGINE_X, flex);
      const engFlexSlope = glbReady ? 0 : wingFlexSlope(ENGINE_X, flex);
      if (glbReady) {
        const fanAngle = reducedMotion ? 0 : state.fanPhase;
        for (let i = 0; i < glbFanLNodes.length; i++) glbFanLNodes[i].rotation.z = fanAngle;
        for (let i = 0; i < glbFanRNodes.length; i++) glbFanRNodes[i].rotation.z = fanAngle;
        const rudderAngle = clamp(state.rudder, -1, 1) * 0.28;
        for (let i = 0; i < glbRudderNodes.length; i++) {
          glbRudderNodes[i].quaternion.setFromAxisAngle(RUDDER_HINGE_AXIS, rudderAngle);
        }
        const sunAlt = clamp(env.uSunDir.value.y, -1, 1);
        const skyRefl = 0.04 + 0.96 * smooth01(sunAlt, -0.06, 0.22);
        for (let i = 0; i < glbMaterials.length; i++) {
          const m = glbMaterials[i];
          const isReflective = m.name === 'KPC_PolishedMetal' || m.name === 'KPC_CockpitGlass' || m.name === 'KPC_Exhaust';
          m.envMapIntensity = skyRefl * (isReflective ? 0.94 : 0.26);
        }
        if (glbFuselageMat) {
          const cabinGlow = smooth01(env.uCity.value, 0.08, 0.62) * 0.92;
          glbFuselageMat.emissive.setRGB(cabinGlow, cabinGlow * 0.88, cabinGlow * 0.68);
        }
      } else {
        for (let i = 0; i < fans.length; i++) {
          const fItem = fans[i];
          fItem.mesh.position.y = fItem.baseY + engFlexY;
          fItem.mesh.rotation.z = reducedMotion ? 0 : state.fanPhase;

          const rItem = reversers[i];
          rItem.mesh.position.y = rItem.baseY + engFlexY;
          rItem.mesh.position.z = rItem.baseZ + state.reverser * 0.92;
          rItem.mesh.rotation.z = rItem.side * engFlexSlope;
        }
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
      uniforms.uThrottle.value = clamp(state.throttle, 0, 1);
      uniforms.uReverser.value = clamp(state.reverser, 0, 1);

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

      // 3D cockpit flight deck & live panoramic screens (visible ONLY in cockpit mode, synced to actual camera roll & reducedMotion)
      const isCockpit = state.cameraMode === 'cockpit';
      const isWing = state.cameraMode === 'wing';
      const enteredCockpit = isCockpit && !cockpitGroup.visible;
      cockpitGroup.visible = isCockpit;
      if (isWing) {
        ensureCabinWindowGroup().visible = true;
      } else if (cabinWindowGroup) {
        cabinWindowGroup.visible = false;
      }
      // Hide exterior nose/fuselage skin from main camera layer (0) in cockpit view so portrait 66-deg vFOV
      // never clips nose skin ahead of lowerBulkhead, while keeping SHADOW_LAYER (1) enabled for runway shadows!
      if (isCockpit) {
        airframeMesh.layers.disable(0);
      } else {
        airframeMesh.layers.enable(0);
      }
      if (glbGroup && glbCockpitLayerHidden !== isCockpit) {
        glbCockpitLayerHidden = isCockpit;
        glbGroup.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            if (isCockpit) obj.layers.disable(0);
            else obj.layers.enable(0);
          }
        });
      }
      if (isCockpit) {
        // Position always follows planeRoot.quaternion (exact banked pilot-eye anchor in both quat and Euler modes)
        cockpitGroup.position.set(0, 2.35, -24.2).applyQuaternion(planeRoot.quaternion);
        // Use full 3D quaternion only for gimbal-lock-free extreme vertical loops in manual non-reducedMotion flight;
        // otherwise always honor reducedMotion (0 roll) and damped camera roll (camRollDeg) cleanly!
        const useLoopQuat = hasQuat && !reducedMotion && !state.assistEnabled && Math.abs(state.pitchDeg) > 82;
        if (useLoopQuat) {
          cockpitGroup.quaternion.copy(planeRoot.quaternion);
        } else {
          const frameRollDeg = reducedMotion
            ? 0
            : typeof camRollDeg === 'number' && Number.isFinite(camRollDeg)
              ? camRollDeg
              : state.bankDeg * 0.45;
          cockpitGroup.rotation.set(state.pitchDeg * RAD, -state.yawDeg * RAD, frameRollDeg === 0 ? 0 : -frameRollDeg * RAD);
        }
      }
      if (isCockpit && typeof document !== 'undefined' && typeof document.createElement === 'function') {
        if (!cockpitCanvasTex) {
          const c = document.createElement('canvas');
          c.width = 1024;
          c.height = 512;
          cockpitCanvasCtx = c.getContext('2d');
          if (cockpitCanvasCtx) {
            cockpitCanvasTex = new THREE.CanvasTexture(c);
            cockpitCanvasTex.generateMipmaps = false;
            cockpitCanvasTex.minFilter = THREE.LinearFilter;
            cockpitCanvasTex.magFilter = THREE.LinearFilter;
            cockpitScreenMat.uniforms.uScreenTex.value = cockpitCanvasTex;
          }
        }
        cockpitScreenAccum += dt;
        const nightNow =
          typeof cockpitCtx?.nightOverride === 'boolean' ? cockpitCtx.nightOverride : env.uCity.value > 0.35;
        let seekChanged = false;
        let curSig = lastCockpitSig;
        if (dt === 0) {
          const runwayKey = cockpitCtx?.runwayLabel ?? '';
          const navKey = cockpitCtx?.navDestCode ?? '';
          const distKey = typeof cockpitCtx?.distKm === 'number' && Number.isFinite(cockpitCtx.distKm) ? Math.round(cockpitCtx.distKm * 10) : '';
          const locKey = typeof cockpitCtx?.locDots === 'number' && Number.isFinite(cockpitCtx.locDots) ? Math.round(cockpitCtx.locDots * 10) : '';
          const gsKey = typeof cockpitCtx?.gsDots === 'number' && Number.isFinite(cockpitCtx.gsDots) ? Math.round(cockpitCtx.gsDots * 10) : '';
          const navDistKey = typeof cockpitCtx?.navDistKm === 'number' && Number.isFinite(cockpitCtx.navDistKm) ? Math.round(cockpitCtx.navDistKm * 10) : '';
          const navBrgKey = typeof cockpitCtx?.navBearingDeg === 'number' && Number.isFinite(cockpitCtx.navBearingDeg) ? Math.round(cockpitCtx.navBearingDeg) : '';
          const navRelKey = typeof cockpitCtx?.navRelBearingDeg === 'number' && Number.isFinite(cockpitCtx.navRelBearingDeg) ? Math.round(cockpitCtx.navRelBearingDeg) : '';
          const navTodKey = typeof cockpitCtx?.navTodKm === 'number' && Number.isFinite(cockpitCtx.navTodKm) ? Math.round(cockpitCtx.navTodKm) : '';
          const rwyHdgKey = typeof cockpitCtx?.runwayHeadingDeg === 'number' && Number.isFinite(cockpitCtx.runwayHeadingDeg) ? Math.round(cockpitCtx.runwayHeadingDeg) : '';
          const gsAngKey = typeof cockpitCtx?.glideSlopeAngleDeg === 'number' && Number.isFinite(cockpitCtx.glideSlopeAngleDeg) ? Math.round(cockpitCtx.glideSlopeAngleDeg * 10) : '';
          curSig = `${runwayKey}|${distKey}|${navKey}|${locKey}|${gsKey}|${navDistKey}|${navBrgKey}|${navRelKey}|${navTodKey}|${cockpitCtx?.navTodActive ? 1 : 0}|${rwyHdgKey}|${gsAngKey}|${Math.round(state.speed)}|${Math.round(state.y)}|${Math.round(state.yawDeg)}|${Math.round(state.pitchDeg * 2)}|${Math.round(state.bankDeg * 2)}|${state.flaps}|${state.gearDown ? 1 : 0}|${state.assistEnabled ? 1 : 0}|${state.phase}|${nightNow ? 1 : 0}`;
          seekChanged = curSig !== lastCockpitSig;
        }
        if (cockpitCanvasCtx && cockpitCanvasTex && (enteredCockpit || seekChanged || nightNow !== lastCockpitNight || cockpitScreenAccum >= 0.15)) {
          cockpitScreenAccum = 0;
          lastCockpitNight = nightNow;
          if (dt === 0) lastCockpitSig = curSig;
          else lastCockpitSig = '';
          cockpitDrawExtra.runwayLabel = cockpitCtx?.runwayLabel;
          cockpitDrawExtra.distKm = cockpitCtx?.distKm;
          cockpitDrawExtra.locDots = cockpitCtx?.locDots;
          cockpitDrawExtra.gsDots = cockpitCtx?.gsDots;
          cockpitDrawExtra.navDestCode = cockpitCtx?.navDestCode ?? null;
          cockpitDrawExtra.navBearingDeg = cockpitCtx?.navBearingDeg ?? null;
          cockpitDrawExtra.navRelBearingDeg = cockpitCtx?.navRelBearingDeg ?? null;
          cockpitDrawExtra.navDistKm = cockpitCtx?.navDistKm ?? null;
          cockpitDrawExtra.navEtaSec = cockpitCtx?.navEtaSec ?? null;
          cockpitDrawExtra.navTodKm = cockpitCtx?.navTodKm ?? null;
          cockpitDrawExtra.navTodActive = Boolean(cockpitCtx?.navTodActive);
          cockpitDrawExtra.runwayHeadingDeg = cockpitCtx?.runwayHeadingDeg ?? null;
          cockpitDrawExtra.glideSlopeAngleDeg = cockpitCtx?.glideSlopeAngleDeg ?? null;
          cockpitDrawExtra.windDirDeg = cockpitCtx?.windDirDeg;
          cockpitDrawExtra.windKt = cockpitCtx?.windKt;
          cockpitDrawExtra.nightMode = nightNow;
          drawCockpitAtlas(cockpitCanvasCtx, extractCockpitDisplaySnapshot(state, cockpitDrawExtra));
          cockpitCanvasTex.needsUpdate = true;
        }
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
      const lightLocalCoords = glbReady ? lightLocalCoordsGlb : lightLocalCoordsProcedural;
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
                side * (glbReady ? 9.25 : ENGINE_X),
                (glbReady ? -2.04 : ENGINE_Y + engFlexY) - 0.25,
                glbReady ? -4.2 : ENGINE_Z + 1.05,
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
          glbReady ? 9.25 : ENGINE_X,
          glbReady ? -2.04 : ENGINE_Y + engFlexY,
          glbReady ? -4.2 : ENGINE_Z,
          contrailStr,
          dt,
          sx,
          sy,
        );
      }
    },
    dispose() {
      disposed = true;
      glbAbort?.abort();
      glbAbort = null;
      disposeGlbResources(null);
      if (cabinWindowGroup && cabinWindowGroup.parent) cabinWindowGroup.parent.remove(cabinWindowGroup);
      cabinWindowGroup = null;
      cabinWindowFrameGeo?.dispose();
      cabinWindowGlassGeo?.dispose();
      cabinWindowFrameMat?.dispose();
      cabinWindowGlassMat?.dispose();
      cabinWindowFrameGeo = null;
      cabinWindowGlassGeo = null;
      cabinWindowFrameMat = null;
      cabinWindowGlassMat = null;
      for (const g of geometries) g.dispose();
      liveryTex.dispose();
      cockpitPlaceholderTex.dispose();
      cockpitCanvasTex?.dispose();
      cockpitScreenMat.dispose();
      mat.dispose();
      depthMat.dispose();
      lightMat.dispose();
      smokeMat.dispose();
      contrails.dispose();
    },
  };
}

export interface AirlinerGroundShadowRig {
  mesh: THREE.Mesh;
  setVisible(visible: boolean): void;
  update(
    state: AirlinerFlightState,
    groundY: number,
    renderX: number,
    renderZ: number,
  ): void;
  dispose(): void;
}

/**
 * Ground-hugging soft analytical Boeing 787-8 silhouette contact shadow mounted cleanly at scene
 * level (outside `PlayerAirlinerRig.group`, preserving the <=18 draw-call rig invariant).
 * Automatically hides above 160 m AGL (0 GPU cost in cruise) and tightens/deepens smoothly during
 * final approach, flare, touchdown, and rollout for instant AERIS-grade height perception.
 */
export function createAirlinerGroundShadow(env: Env): AirlinerGroundShadowRig {
  const geo = new THREE.PlaneGeometry(88, 88);
  geo.rotateX(-Math.PI * 0.5);

  const uAglM = { value: 200 };
  const uBankRad = { value: 0 };

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uSunDir: env.uSunDir,
      uAglM,
      uBankRad,
    },
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -5,
    vertexShader: /* glsl */ `
      varying vec2 vLocalXZ;
      void main() {
        vLocalXZ = position.xz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform float uAglM;
      uniform float uBankRad;
      varying vec2 vLocalXZ;

      float sdSeg(vec2 p, vec2 a, vec2 b, float rA, float rB) {
        vec2 pa = p - a;
        vec2 ba = b - a;
        float h = clamp(dot(pa, ba) / max(1e-4, dot(ba, ba)), 0.0, 1.0);
        return length(pa - ba * h) - mix(rA, rB, h);
      }

      void main() {
        // Foreshorten wingspan slightly with aircraft bank angle
        float wingCos = max(0.35, cos(uBankRad));
        vec2 p = vec2(abs(vLocalXZ.x) / wingCos, vLocalXZ.y);

        // Authentic tapered Boeing 787-8 top-down planform SDF (nose at -Z, tailcone at +Z)
        float dNose = sdSeg(p, vec2(0.0, -26.5), vec2(0.0, -14.0), 0.95, 2.85);
        float dBarrel = sdSeg(p, vec2(0.0, -14.0), vec2(0.0, 11.5), 2.85, 2.85);
        float dTailcone = sdSeg(p, vec2(0.0, 11.5), vec2(0.0, 26.8), 2.85, 0.72);
        float dFuse = min(dNose, min(dBarrel, dTailcone));
        // Swept main wing (root z=-2.0 to raked tip x=29.2, z=11.8)
        float dWing = sdSeg(p, vec2(2.4, -2.0), vec2(29.2, 11.8), 4.6, 1.15);
        // Twin underwing GEnx-1B nacelles
        float dEng = sdSeg(p, vec2(9.6, -7.2), vec2(9.6, -1.6), 1.75, 1.45);
        // Swept horizontal tailplane
        float dTail = sdSeg(p, vec2(1.0, 21.6), vec2(10.6, 26.2), 2.25, 0.85);

        float d = min(min(dFuse, dWing), min(dEng, dTail));

        // Physically motivated penumbra softening & fade with wheel height AGL (0..160 m)
        float aglT = clamp(uAglM / 160.0, 0.0, 1.0);
        float blur = mix(1.35, 11.5, aglT);
        float mask = 1.0 - smoothstep(-blur * 0.35, blur, d);

        // Tighter extra under-belly + main-gear contact ambient occlusion below 10 m AGL
        float contactT = 1.0 - smoothstep(0.0, 10.0, uAglM);
        float dBelly = sdSeg(p, vec2(0.0, -20.5), vec2(0.0, 12.0), 2.1, 3.2);
        float contactMask = (1.0 - smoothstep(-0.8, 2.8, dBelly)) * contactT;

        // Smooth edge feather near the 44 m quad boundary so high-AGL penumbra never clips sharply
        float edgeDist = max(abs(vLocalXZ.x), abs(vLocalXZ.y));
        float edgeFade = 1.0 - smoothstep(38.0, 44.0, edgeDist);

        // Subtle apron/daylight calibration so shadow never looks harsh at midnight
        float sunVis = mix(0.28, 1.0, smoothstep(-0.08, 0.18, uSunDir.y));
        float alpha = clamp((mask * mix(0.46, 0.0, aglT * aglT) + contactMask * 0.28) * sunVis * edgeFade, 0.0, 0.68);
        if (alpha < 0.005) discard;
        gl_FragColor = vec4(0.02, 0.028, 0.042, alpha);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'airliner-contact-shadow-v1';

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'player-airliner-ground-shadow';
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.renderOrder = 2;

  return {
    mesh,
    setVisible(visible: boolean) {
      mesh.visible = visible;
    },
    update(state, groundY, renderX, renderZ) {
      const agl = Number.isFinite(state.wheelAgl) ? Math.max(0, state.wheelAgl) : Math.max(0, state.y - groundY);
      if (!Number.isFinite(groundY) || agl >= 160) {
        mesh.visible = false;
        return;
      }
      // Gently project shadow away from sun azimuth in true-metre render space; fades smoothly near sunrise/sunset
      // and converges dead-center under the wheels at touchdown (wheelAgl = 0)!
      const sun = env.uSunDir.value;
      const sunFade = smooth01(sun.y, 0.02, 0.14);
      const elev = Math.max(0.26, sun.y);
      const projDist = Math.min(agl, 48) * 0.36 * sunFade;
      const offX = clamp((-sun.x / elev) * projDist, -26, 26);
      const offZ = clamp((-sun.z / elev) * projDist, -26, 26);

      mesh.position.set(renderX + offX, groundY + 0.24, renderZ + offZ);
      mesh.rotation.set(0, -state.yawDeg * RAD, 0);
      uAglM.value = agl;
      uBankRad.value = clamp(state.bankDeg, -70, 70) * RAD;
      mesh.visible = true;
      mesh.updateMatrixWorld(true);
    },
    dispose() {
      geo.dispose();
      mat.dispose();
    },
  };
}
