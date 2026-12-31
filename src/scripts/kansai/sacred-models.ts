import * as THREE from 'three';
import {finishSteps} from '../hero/task-yield.ts';
import {ENV_GLSL,SHADOW_GLSL,type Env} from '../hero/env.ts';
import {VALLEY_MIST_GLSL} from '../hero/valley-mist-glsl.ts';
import {HOME_BOUNDARY,type boundaryUniforms} from '../hero/regional-boundary.ts';
import type {QualityTier} from '../hero/adaptive-quality.ts';
import {DEFAULT_FOCAL_PIXELS,buildingLodBudgetForTier,selectSacredFarLod} from '../hero/building-lod.ts';

export type SacredDetail = 'full' | 'far';

export interface SacredLodOptions {
  tier?: QualityTier;
  focalPixels?: number;
  groundY?: number;
}

/** Dedicated reusable architectural models for Japanese shrines, temples, pagodas, gates and torii. */
export const SACRED = {
  temple: 0,
  shrine: 1,
  shrineVermilion: 2,
  pagoda: 3,
  gate: 4,
  torii: 5,
  toriiStone: 6,
} as const;
export type SacredKind = (typeof SACRED)[keyof typeof SACRED];

export interface SacredBuilding {
  /** Local metres in Kyoto tangent plane (+x east, +z south). */
  x: number;
  z: number;
  /** Long axis width and short axis depth in metres. */
  w: number;
  d: number;
  /** Orientation of the w axis in the x/z plane, radians (same convention as BoxBuilding). */
  angle: number;
  /** Total height from ground to ridge/spire in metres. */
  h: number;
  kind: SacredKind;
  /** Optional variant seed 0..1 for subtle natural roof/timber variation. */
  seed?: number;
}

// Each architectural surface combines an authored linear RGB colour with a floodlight intensity.
const palette: { rgb: readonly number[]; surfaces: Map<number, number> }[] = [];
function swatch(r: number, g: number, b: number) {
  return palette.push({ rgb: [r, g, b], surfaces: new Map() }) - 1;
}
const WOOD_DARK = swatch(0.11, 0.06, 0.028);
const WOOD_HINOKI = swatch(0.23, 0.145, 0.075);
const PLASTER = swatch(0.56, 0.53, 0.45);
const PLASTER_WARM = swatch(0.47, 0.43, 0.35);
const STONE = swatch(0.24, 0.23, 0.2);
const STONE_PALE = swatch(0.36, 0.35, 0.32);
const SHUTTER = swatch(0.032, 0.026, 0.02);
const VERMILION = swatch(0.56, 0.072, 0.026);
const KAWARA_DARK = swatch(0.048, 0.052, 0.056);
const KAWARA_SLATE = swatch(0.065, 0.068, 0.072);
const BARK_ROOF = swatch(0.088, 0.065, 0.046);
const COPPER_GREEN = swatch(0.065, 0.145, 0.105);
const BRONZE = swatch(0.075, 0.068, 0.045);
const GOLD = swatch(0.58, 0.4, 0.09);
// Stable indices let newly streamed buildings share the same table as the Kyoto centre.
const surfaceCapacity = 128;
const surfaceUniform = { value: new Float32Array(surfaceCapacity * 4) };
let surfaceCount = 0;
function surfaceIndex(color: number, glow: number) {
  const { rgb, surfaces } = palette[color];
  const intensity = Math.fround(glow);
  const existing = surfaces.get(intensity);
  if (existing !== undefined) return existing;
  if (surfaceCount === surfaceCapacity) throw new Error('Sacred surface palette is full');
  const index = surfaceCount++;
  surfaceUniform.value.set(rgb, index * 4);
  surfaceUniform.value[index * 4 + 3] = intensity;
  surfaces.set(intensity, index);
  return index;
}

/** Skirt depth below the centre ground sample so hillside shrines and temples never float. */
const SKIRT = 3.2;

class SacredBuilder {
  private cap = 4096;
  private count = 0;
  private pos = new Float32Array(this.cap * 3);
  private nrm = new Float32Array(this.cap * 3);
  private surfaces = new Uint8Array(this.cap);

  private ox = 0;
  private oy = 0;
  private oz = 0;
  private cos = 1;
  private sin = 0;

  private ensure(extra: number) {
    const need = this.count + extra;
    if (need <= this.cap) return;
    let next = this.cap;
    while (next < need) next <<= 1;
    const grow3 = (src: Float32Array) => { const dst = new Float32Array(next * 3); dst.set(src.subarray(0, this.count * 3)); return dst; };
    this.pos = grow3(this.pos);
    this.nrm = grow3(this.nrm);
    const surfaces = new Uint8Array(next);
    surfaces.set(this.surfaces.subarray(0, this.count));
    this.surfaces = surfaces;
    this.cap = next;
  }

  setFrame(x: number, y: number, z: number, angle: number) {
    this.ox = x;
    this.oy = y;
    this.oz = z;
    this.cos = Math.cos(angle);
    this.sin = Math.sin(angle);
  }

  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, color: number, glow = 0.16) {
    const ox = this.ox, oy = this.oy, oz = this.oz, cs = this.cos, sn = this.sin;
    const wax = ox + cs * ax - sn * az, way = oy + ay, waz = oz + sn * ax + cs * az;
    const wbx = ox + cs * bx - sn * bz, wby = oy + by, wbz = oz + sn * bx + cs * bz;
    const wcx = ox + cs * cx - sn * cz, wcy = oy + cy, wcz = oz + sn * cx + cs * cz;
    const ux = wbx - wax, uy = wby - way, uz = wbz - waz;
    const vx = wcx - wax, vy = wcy - way, vz = wcz - waz;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-6) return;
    const inv = 1 / len;
    const enx = nx * inv, eny = ny * inv, enz = nz * inv;
    this.ensure(3);
    const o3 = this.count * 3, o1 = this.count;
    const pos = this.pos, nrm = this.nrm;
    pos[o3] = wax; pos[o3 + 1] = way; pos[o3 + 2] = waz;
    pos[o3 + 3] = wbx; pos[o3 + 4] = wby; pos[o3 + 5] = wbz;
    pos[o3 + 6] = wcx; pos[o3 + 7] = wcy; pos[o3 + 8] = wcz;
    nrm[o3] = enx; nrm[o3 + 1] = eny; nrm[o3 + 2] = enz;
    nrm[o3 + 3] = enx; nrm[o3 + 4] = eny; nrm[o3 + 5] = enz;
    nrm[o3 + 6] = enx; nrm[o3 + 7] = eny; nrm[o3 + 8] = enz;
    this.surfaces[o1] = this.surfaces[o1 + 1] = this.surfaces[o1 + 2] = surfaceIndex(color, glow);
    this.count += 3;
  }

  quad(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
    color: number, glow = 0.16,
  ) {
    this.tri(ax, ay, az, bx, by, bz, cx, cy, cz, color, glow);
    this.tri(ax, ay, az, cx, cy, cz, dx, dy, dz, color, glow);
  }

  box(w: number, h: number, d: number, cx: number, cy: number, cz: number, color: number, glow = 0.16) {
    if (w < 1e-5 || h < 1e-5 || d < 1e-5) return;
    const x0 = cx - w * 0.5, x1 = cx + w * 0.5;
    const y0 = this.oy + cy - h * 0.5, y1 = this.oy + cy + h * 0.5;
    const z0 = cz - d * 0.5, z1 = cz + d * 0.5;
    const ox = this.ox, oz = this.oz, cs = this.cos, sn = this.sin;
    // Four horizontal corners in world space (00: x0,z0; 10: x1,z0; 11: x1,z1; 01: x0,z1)
    const x00 = ox + cs * x0 - sn * z0, z00 = oz + sn * x0 + cs * z0;
    const x10 = ox + cs * x1 - sn * z0, z10 = oz + sn * x1 + cs * z0;
    const x11 = ox + cs * x1 - sn * z1, z11 = oz + sn * x1 + cs * z1;
    const x01 = ox + cs * x0 - sn * z1, z01 = oz + sn * x0 + cs * z1;
    this.ensure(36);
    const pos = this.pos, nrm = this.nrm;
    let o3 = this.count * 3;
    this.surfaces.fill(surfaceIndex(color, glow), this.count, this.count + 36);
    const face = (
      ax: number, ay: number, az: number,
      bx: number, by: number, bz: number,
      ex: number, ey: number, ez: number,
      dx: number, dy: number, dz: number,
      nx: number, ny: number, nz: number,
    ) => {
      pos[o3] = ax; pos[o3 + 1] = ay; pos[o3 + 2] = az;
      pos[o3 + 3] = bx; pos[o3 + 4] = by; pos[o3 + 5] = bz;
      pos[o3 + 6] = ex; pos[o3 + 7] = ey; pos[o3 + 8] = ez;
      pos[o3 + 9] = ax; pos[o3 + 10] = ay; pos[o3 + 11] = az;
      pos[o3 + 12] = ex; pos[o3 + 13] = ey; pos[o3 + 14] = ez;
      pos[o3 + 15] = dx; pos[o3 + 16] = dy; pos[o3 + 17] = dz;
      for (let k = 0; k < 18; k += 3) {
        nrm[o3 + k] = nx; nrm[o3 + k + 1] = ny; nrm[o3 + k + 2] = nz;
      }
      o3 += 18;
    };
    // +Z front, -Z back, +X right, -X left, +Y top, -Y bottom
    face(x01, y0, z01, x11, y0, z11, x11, y1, z11, x01, y1, z01, -sn, 0, cs);
    face(x10, y0, z10, x00, y0, z00, x00, y1, z00, x10, y1, z10, sn, 0, -cs);
    face(x11, y0, z11, x10, y0, z10, x10, y1, z10, x11, y1, z11, cs, 0, sn);
    face(x00, y0, z00, x01, y0, z01, x01, y1, z01, x00, y1, z00, -cs, 0, -sn);
    face(x01, y1, z01, x11, y1, z11, x10, y1, z10, x00, y1, z00, 0, 1, 0);
    face(x00, y0, z00, x10, y0, z10, x11, y0, z11, x01, y0, z01, 0, -1, 0);
    this.count += 36;
  }

  /** Curved Japanese sweeping roof (irimoya/yosemune/pyramidal) with upturned eaves and ridge beam. */
  curvedRoof(w: number, d: number, h: number, y: number, color: number, pyramidal = false, glow = 0.18) {
    const outline: [number, number][] = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
    const profile: [number, number][] = [[1, 0], [0.92, 0.045], [0.78, 0.19], [0.58, 0.46], [0.36, 0.78], [0.22, 1]];
    const rings = new Float64Array(profile.length * 8 * 3);
    const cornerTurn = Math.min(0.45, Math.max(0.12, h * 0.085));
    for (let r = 0; r < profile.length; r++) {
      const [scale, t] = profile[r];
      const sx = t === 1 && pyramidal ? 0.02 : scale;
      const sz = t === 1 ? 0.02 : scale;
      const turnAmt = cornerTurn * Math.max(0, (scale - 0.78) / 0.22);
      const baseY = y + h * t;
      for (let i = 0; i < 8; i++) {
        const [ox, oz] = outline[i];
        const k = (r * 8 + i) * 3;
        rings[k] = ox * w * 0.5 * sx;
        rings[k + 1] = baseY + (ox !== 0 && oz !== 0 ? turnAmt : 0);
        rings[k + 2] = oz * d * 0.5 * sz;
      }
    }
    for (let r = 0; r < profile.length - 1; r++) {
      for (let i = 0; i < 8; i++) {
        const next = (i + 1) & 7;
        const a = (r * 8 + i) * 3, b = ((r + 1) * 8 + i) * 3, c = (r * 8 + next) * 3, e = ((r + 1) * 8 + next) * 3;
        this.tri(rings[a], rings[a + 1], rings[a + 2], rings[b], rings[b + 1], rings[b + 2], rings[c], rings[c + 1], rings[c + 2], color, glow);
        this.tri(rings[c], rings[c + 1], rings[c + 2], rings[b], rings[b + 1], rings[b + 2], rings[e], rings[e + 1], rings[e + 2], color, glow);
      }
    }
    const topBase = (profile.length - 1) * 8;
    const apexY = y + h;
    for (let i = 0; i < 8; i++) {
      const next = (i + 1) & 7;
      const tn = (topBase + next) * 3, ti = (topBase + i) * 3;
      this.tri(0, apexY, 0, rings[tn], rings[tn + 1], rings[tn + 2], rings[ti], rings[ti + 1], rings[ti + 2], color, glow);
    }
    // Overhanging eave fascia underside + main ridge beam (mune) + end caps (onigawara)
    this.box(w * 0.98, Math.max(0.16, h * 0.05), d * 0.98, 0, y - Math.max(0.08, h * 0.025), 0, color, glow);
    const ridgeLen = pyramidal ? Math.max(0.35, w * 0.06) : Math.max(0.5, w * 0.36);
    const ridgeH = Math.min(0.48, Math.max(0.22, h * 0.1));
    this.box(ridgeLen, ridgeH, Math.min(0.45, Math.max(0.24, d * 0.04)), 0, y + h + ridgeH * 0.35, 0, color, glow + 0.08);
    if (!pyramidal) {
      const cap = Math.min(0.55, Math.max(0.26, ridgeH * 1.15));
      for (const side of [-1, 1]) {
        this.box(cap * 0.55, cap * 1.3, cap * 0.85, side * ridgeLen * 0.5, y + h + cap * 0.55, 0, color, glow + 0.12);
      }
    }
  }

  /** Curved gabled shrine roof (nagare-zukuri / shinmei-zukuri) with chigi finials and katsuogi billets. */
  shrineRoof(w: number, d: number, h: number, y: number, roofColor: number, trimColor: number, glow = 0.2) {
    const profile: [number, number][] = [[1.0, 0], [0.85, 0.1], [0.62, 0.34], [0.34, 0.68], [0, 1.0]];
    const halfW = w * 0.52;
    const halfD = d * 0.54;
    const ridgeY = y + h;
    // Left and right curved roof slopes along the x ridge
    for (const side of [-1, 1]) {
      for (let i = 0; i < profile.length - 1; i++) {
        const [s0, t0] = profile[i], [s1, t1] = profile[i + 1];
        const z0 = side * halfD * s0, z1 = side * halfD * s1;
        const y0 = y + h * t0, y1 = y + h * t1;
        if (side > 0) this.quad(-halfW, y0, z0, halfW, y0, z0, halfW, y1, z1, -halfW, y1, z1, roofColor, glow);
        else this.quad(halfW, y0, z0, -halfW, y0, z0, -halfW, y1, z1, halfW, y1, z1, roofColor, glow);
      }
    }
    // Gable wall triangles on both x ends
    for (const end of [-1, 1]) {
      const x = end * halfW * 0.92;
      if (end > 0) this.tri(x, y, halfD * 0.82, x, y, -halfD * 0.82, x, ridgeY, 0, trimColor, glow);
      else this.tri(x, y, -halfD * 0.82, x, y, halfD * 0.82, x, ridgeY, 0, trimColor, glow);
    }
    // Eave underside & prominent ridge log (munagi)
    this.box(w * 1.02, Math.max(0.14, h * 0.045), d * 1.04, 0, y - 0.08, 0, roofColor, glow);
    const ridgeW = Math.min(0.46, Math.max(0.22, d * 0.055));
    this.box(w * 1.06, ridgeW * 1.15, ridgeW, 0, ridgeY + ridgeW * 0.38, 0, trimColor, glow + 0.12);

    // Katsuogi (鰹木): horizontal billets spaced along the ridge
    const billetCount = Math.min(7, Math.max(3, Math.round(w / 2.8) | 1));
    const billetLen = Math.min(2.1, Math.max(0.85, d * 0.2));
    const billetThick = Math.min(0.32, Math.max(0.16, ridgeW * 0.78));
    for (let i = 0; i < billetCount; i++) {
      const lx = billetCount === 1 ? 0 : ((i / (billetCount - 1)) - 0.5) * w * 0.62;
      this.box(billetThick, billetThick, billetLen, lx, ridgeY + ridgeW * 0.95, 0, trimColor, glow + 0.15);
    }
    // Chigi (千木): crossed V-shaped gable finials at both ends of the ridge
    const chigiRise = Math.min(1.85, Math.max(0.65, h * 0.42));
    const chigiSpan = Math.min(1.4, Math.max(0.5, d * 0.16));
    const chigiThick = Math.min(0.22, Math.max(0.11, ridgeW * 0.5));
    for (const end of [-1, 1]) {
      const x = end * (halfW * 0.82);
      for (const side of [-1, 1]) {
        const steps = 2;
        for (let k = 0; k < steps; k++) {
          const t = (k + 0.5) / steps;
          this.box(
            chigiThick,
            chigiRise / steps + 0.08,
            chigiThick,
            x,
            ridgeY + chigiRise * t,
            side * chigiSpan * t,
            trimColor,
            glow + 0.18,
          );
        }
      }
    }
  }

  /** Build a Buddhist temple hall (本堂・仏殿), single- or double-tiered depending on scale. */
  templeHall(b: SacredBuilding) {
    const w = Math.max(4.5, b.w), d = Math.max(4.0, b.d), h = Math.max(4.5, b.h);
    const seed = b.seed ?? 0.5;
    const doubleRoof = h >= 13 && w * d >= 300;
    const roofColor = seed < 0.7 ? KAWARA_DARK : KAWARA_SLATE;
    const base = Math.min(1.4, Math.max(0.55, h * 0.08));
    const wallH = h * (doubleRoof ? 0.52 : 0.58);

    // Stone plinth (kidan) extending below ground so hillside sites never float
    this.box(w * 0.88, base + SKIRT, d * 0.88, 0, (base - SKIRT) * 0.5, 0, STONE, 0.08);
    // Sanctuary core walls (lime plaster)
    this.box(w * 0.72, Math.max(1.5, wallH - base), d * 0.68, 0, (wallH + base) * 0.5, 0, PLASTER_WARM, 0.14);
    // Timber veranda (engawa)
    this.box(w * 0.84, 0.24, d * 0.84, 0, base + 0.12, 0, WOOD_DARK, 0.14);
    // Front & rear bay colonnade + lattice shutters
    const bays = Math.min(9, Math.max(3, Math.round(w / 3.8)));
    const colThick = Math.min(0.42, Math.max(0.22, w * 0.02));
    for (const side of [-1, 1]) {
      for (let i = 0; i <= bays; i++) {
        const x = (i / bays - 0.5) * w * 0.78;
        this.box(colThick, wallH - base, colThick, x, (wallH + base) * 0.5, side * d * 0.37, WOOD_DARK, 0.18);
        if (i < bays) {
          this.box(w * 0.78 / bays - colThick * 1.15, (wallH - base) * 0.56, 0.18,
            x + w * 0.39 / bays, base + (wallH - base) * 0.44, side * d * 0.35, SHUTTER, 0.08);
        }
      }
      this.box(w * 0.82, Math.min(0.38, wallH * 0.07), colThick * 1.15, 0, wallH - 0.25, side * d * 0.375, WOOD_DARK, 0.16);
      const sideCols = Math.min(5, Math.max(2, Math.round(d / 4.2)));
      for (let i = 1; i < sideCols; i++) {
        const z = (i / sideCols - 0.5) * d * 0.74;
        this.box(colThick, wallH - base, colThick, side * w * 0.38, (wallH + base) * 0.5, z, WOOD_DARK, 0.18);
      }
    }
    // Front entrance stone steps
    const steps = 3;
    for (let i = 0; i < steps; i++) {
      const sh = base * (i + 1) / steps;
      this.box(Math.min(w * 0.32, 8), sh, 0.9, 0, sh * 0.5, d * 0.44 + (steps - 1 - i) * 0.75, STONE_PALE, 0.1);
    }
    if (doubleRoof) {
      this.curvedRoof(w * 1.06, d * 1.06, h * 0.18, wallH, roofColor, false, 0.18);
      this.box(w * 0.56, h * 0.14, d * 0.48, 0, wallH + h * 0.16, 0, PLASTER_WARM, 0.16);
      this.curvedRoof(w * 0.84, d * 0.84, h * 0.24, wallH + h * 0.23, roofColor, false, 0.2);
    } else {
      this.curvedRoof(w * 1.08, d * 1.08, Math.max(1.5, h - wallH), wallH, roofColor, w / d < 1.15 && w < 10, 0.18);
    }
  }

  /** Build a Shinto shrine hall (本殿・拝殿), either vermilion or natural hinoki timber. */
  shrineHall(b: SacredBuilding, vermilion: boolean) {
    const w = Math.max(3.6, b.w), d = Math.max(3.2, b.d), h = Math.max(4.2, b.h);
    const seed = b.seed ?? 0.5;
    const pillar = vermilion ? VERMILION : WOOD_HINOKI;
    const wall = vermilion ? PLASTER : (seed < 0.5 ? PLASTER_WARM : WOOD_HINOKI);
    const roofTone = vermilion
      ? (seed < 0.45 ? COPPER_GREEN : KAWARA_DARK)
      : (seed < 0.55 ? BARK_ROOF : COPPER_GREEN);
    const trim = vermilion ? VERMILION : WOOD_HINOKI;
    const base = Math.min(1.2, Math.max(0.5, h * 0.1));
    const wallH = h * 0.54;
    const glow = vermilion ? 0.38 : 0.2;

    // Stone base with slope skirt
    this.box(w * 0.88, base + SKIRT, d * 0.88, 0, (base - SKIRT) * 0.5, 0, STONE, 0.08);
    // Veranda deck & low balustrade (kouran)
    this.box(w * 0.86, 0.24, d * 0.86, 0, base + 0.12, 0, pillar, glow * 0.7);
    const railY = base + 0.75;
    for (const side of [-1, 1]) {
      this.box(w * 0.86, 0.12, 0.12, 0, railY, side * d * 0.42, pillar, glow * 0.8);
      this.box(0.12, 0.12, d * 0.86, side * w * 0.42, railY, 0, pillar, glow * 0.8);
    }
    // Inner sanctuary box
    this.box(w * 0.68, Math.max(1.2, wallH - base), d * 0.62, 0, (wallH + base) * 0.5, 0, wall, glow * 0.65);
    // Front & rear shrine columns and horizontal lintel
    const bays = Math.min(7, Math.max(2, Math.round(w / 3.2)));
    const colThick = Math.min(0.36, Math.max(0.18, w * 0.022));
    for (const side of [-1, 1]) {
      for (let i = 0; i <= bays; i++) {
        const x = (i / bays - 0.5) * w * 0.76;
        this.box(colThick, wallH - base, colThick, x, (wallH + base) * 0.5, side * d * 0.34, pillar, glow);
        if (i < bays) {
          this.box(w * 0.76 / bays - colThick * 1.2, (wallH - base) * 0.48, 0.14,
            x + w * 0.38 / bays, base + (wallH - base) * 0.42, side * d * 0.32, SHUTTER, 0.08);
        }
      }
      this.box(w * 0.8, 0.26, colThick * 1.15, 0, wallH - 0.2, side * d * 0.345, pillar, glow);
    }
    // Front steps & gold accent crest on front beam
    for (let i = 0; i < 3; i++) {
      const sh = base * (i + 1) / 3;
      this.box(Math.min(w * 0.3, 6), sh, 0.75, 0, sh * 0.5, d * 0.44 + (2 - i) * 0.65, pillar, glow * 0.7);
    }
    this.box(Math.min(0.9, w * 0.08), Math.min(0.9, h * 0.08), 0.14, 0, wallH - 0.2, d * 0.37, GOLD, 0.45);
    this.shrineRoof(w * 1.1, d * 1.12, Math.max(1.6, h - wallH), wallH, roofTone, trim, glow * 0.6);
  }

  /** Build a 3- or 5-storey pagoda (三重塔 / 五重塔) with curved eaves and bronze finial spire. */
  pagoda(b: SacredBuilding) {
    const side = Math.max(4.5, Math.min(16, (b.w + b.d) * 0.5));
    const h = Math.max(14, b.h);
    const storeys = h >= 24 ? 5 : 3;
    const spire = h * 0.23;
    const base = 1.1;
    const step = (h - spire - base) / storeys;
    const body = (b.seed ?? 0) > 0.55 ? VERMILION : WOOD_DARK;

    this.box(side * 1.35, base + SKIRT, side * 1.35, 0, (base - SKIRT) * 0.5, 0, STONE, 0.15);
    let y = base;
    for (let i = 0; i < storeys; i++) {
      const t = i / Math.max(1, storeys - 1);
      const s = side * (0.64 - 0.18 * t);
      const bodyH = step * 0.56, roofH = step * 0.44;
      this.box(s, bodyH, s, 0, y + bodyH * 0.5, 0, body, 0.42);
      this.box(s * 0.9, bodyH * 0.48, s * 1.03, 0, y + bodyH * 0.5, 0, body === VERMILION ? PLASTER : PLASTER_WARM, 0.35);
      this.box(s * 1.03, bodyH * 0.48, s * 0.9, 0, y + bodyH * 0.5, 0, body === VERMILION ? PLASTER : PLASTER_WARM, 0.35);
      this.curvedRoof(s * 2.02, s * 2.02, roofH, y + bodyH, KAWARA_DARK, true, 0.25);
      y += step;
    }
    // Bronze sorin spire
    const mastW = Math.max(0.24, side * 0.04);
    this.box(mastW, spire, mastW, 0, y + spire * 0.5, 0, BRONZE, 0.5);
    for (let k = 0; k < 5; k++) {
      const rw = mastW * (2.6 - k * 0.22);
      this.box(rw, 0.16, rw, 0, y + spire * (0.28 + k * 0.11), 0, BRONZE, 0.5);
    }
  }

  /** Build an open-bay temple Sanmon or shrine Romon gate (山門 / 楼門). */
  gate(b: SacredBuilding) {
    const w = Math.max(4.5, b.w), d = Math.max(3.2, b.d), h = Math.max(5.0, b.h);
    const vermilion = (b.seed ?? 0) > 0.62;
    const twoStorey = h >= 8.5;
    const pillar = vermilion ? VERMILION : WOOD_DARK;
    const glow = vermilion ? 0.42 : 0.22;
    const deck = twoStorey ? h * 0.44 : h * 0.58;
    const col = Math.min(0.55, Math.max(0.26, w * 0.04));

    // Low footing skirt under outer side walls, keeping central passage visually open
    for (const end of [-1, 1]) {
      this.box(w * 0.22, 0.45 + SKIRT, d * 0.85, end * w * 0.37, (0.45 - SKIRT) * 0.5, 0, STONE, 0.08);
      this.box(w * 0.2, deck * 0.88, d * 0.55, end * w * 0.36, deck * 0.44, 0, vermilion ? PLASTER : WOOD_DARK, glow * 0.8);
    }
    // Four front + four rear timber pillars framing the open central passage
    for (const side of [-1, 1]) {
      for (const fx of [-0.42, -0.15, 0.15, 0.42]) {
        this.box(col, deck, col, fx * w, deck * 0.5, side * d * 0.35, pillar, glow);
      }
      this.box(w * 0.9, 0.34, col * 1.15, 0, deck - 0.22, side * d * 0.35, pillar, glow);
    }
    if (twoStorey) {
      // Lower eave canopy + upper gallery + sweeping main roof
      this.curvedRoof(w * 1.12, d * 1.12, h * 0.14, deck - 0.35, KAWARA_DARK, false, 0.2);
      const upperBase = deck + h * 0.06;
      const upperH = h * 0.22;
      this.box(w * 0.82, 0.28, d * 0.72, 0, upperBase, 0, pillar, glow);
      this.box(w * 0.74, upperH, d * 0.58, 0, upperBase + upperH * 0.5, 0, vermilion ? PLASTER : PLASTER_WARM, glow * 0.8);
      this.curvedRoof(w * 1.05, d * 1.05, Math.max(1.5, h - upperBase - upperH), upperBase + upperH, KAWARA_DARK, false, 0.22);
    } else {
      this.curvedRoof(w * 1.14, d * 1.14, Math.max(1.4, h - deck), deck, KAWARA_DARK, false, 0.2);
    }
  }

  /** Build a Shinto Torii gate (鳥居), either vermilion or granite stone. */
  torii(b: SacredBuilding, stone: boolean) {
    const w = Math.max(2.6, Math.min(26, b.w));
    const h = Math.max(3.0, Math.min(24, b.h || w * 0.95));
    const main = stone ? STONE_PALE : VERMILION;
    const cap = stone ? STONE : KAWARA_DARK;
    const glow = stone ? 0.18 : 0.45;
    const r = Math.min(0.85, Math.max(0.14, w * 0.055));
    const span = w * 0.34;
    for (const side of [-1, 1]) {
      this.box(r * 2.1, h * 0.9 + SKIRT, r * 2.1, side * span, (h * 0.9 - SKIRT) * 0.5, 0, main, glow);
      this.box(r * 2.9, Math.min(1.2, h * 0.13), r * 2.9, side * span, Math.min(0.6, h * 0.065), 0, cap, 0.15);
    }
    // Lower tie-beam (nuki)
    this.box(w * 0.92, Math.max(0.18, h * 0.065), r * 1.7, 0, h * 0.68, 0, main, glow);
    // Upper shimaki + wider upturned kasagi cap
    this.box(w * 1.02, Math.max(0.2, h * 0.075), r * 2.4, 0, h * 0.9, 0, main, glow);
    this.box(w * 1.1, Math.max(0.16, h * 0.06), r * 2.8, 0, h * 0.97, 0, cap, 0.22);
    // Upturned kasagi tips
    for (const side of [-1, 1]) {
      this.box(w * 0.12, Math.max(0.16, h * 0.055), r * 2.8, side * w * 0.53, h * 1.01, 0, cap, 0.22);
    }
    // Central name plaque (gakuzuka)
    this.box(Math.max(0.28, w * 0.11), Math.max(0.45, h * 0.16), r * 1.1, 0, h * 0.79, 0, stone ? STONE : SHUTTER, 0.28);
  }

  /** Wall-only rectangular prism (no top/bottom caps) for lightweight far silhouettes. */
  wallBox(w: number, h: number, d: number, cx: number, cy: number, cz: number, color: number, glow = 0.16) {
    if (w < 1e-5 || h < 1e-5 || d < 1e-5) return;
    const x0 = cx - w * 0.5, x1 = cx + w * 0.5;
    const y0 = this.oy + cy - h * 0.5, y1 = this.oy + cy + h * 0.5;
    const z0 = cz - d * 0.5, z1 = cz + d * 0.5;
    const ox = this.ox, oz = this.oz, cs = this.cos, sn = this.sin;
    const x00 = ox + cs * x0 - sn * z0, z00 = oz + sn * x0 + cs * z0;
    const x10 = ox + cs * x1 - sn * z0, z10 = oz + sn * x1 + cs * z0;
    const x11 = ox + cs * x1 - sn * z1, z11 = oz + sn * x1 + cs * z1;
    const x01 = ox + cs * x0 - sn * z1, z01 = oz + sn * x0 + cs * z1;
    this.ensure(24);
    const pos = this.pos, nrm = this.nrm;
    let o3 = this.count * 3;
    this.surfaces.fill(surfaceIndex(color, glow), this.count, this.count + 24);
    const face = (
      ax: number, ay: number, az: number,
      bx: number, by: number, bz: number,
      ex: number, ey: number, ez: number,
      dx: number, dy: number, dz: number,
      nx: number, ny: number, nz: number,
    ) => {
      pos[o3] = ax; pos[o3 + 1] = ay; pos[o3 + 2] = az;
      pos[o3 + 3] = bx; pos[o3 + 4] = by; pos[o3 + 5] = bz;
      pos[o3 + 6] = ex; pos[o3 + 7] = ey; pos[o3 + 8] = ez;
      pos[o3 + 9] = ax; pos[o3 + 10] = ay; pos[o3 + 11] = az;
      pos[o3 + 12] = ex; pos[o3 + 13] = ey; pos[o3 + 14] = ez;
      pos[o3 + 15] = dx; pos[o3 + 16] = dy; pos[o3 + 17] = dz;
      for (let k = 0; k < 18; k += 3) {
        nrm[o3 + k] = nx; nrm[o3 + k + 1] = ny; nrm[o3 + k + 2] = nz;
      }
      o3 += 18;
    };
    face(x01, y0, z01, x11, y0, z11, x11, y1, z11, x01, y1, z01, -sn, 0, cs);
    face(x10, y0, z10, x00, y0, z00, x00, y1, z00, x10, y1, z10, sn, 0, -cs);
    face(x11, y0, z11, x10, y0, z10, x10, y1, z10, x11, y1, z11, cs, 0, sn);
    face(x00, y0, z00, x01, y0, z01, x01, y1, z01, x00, y1, z00, -cs, 0, -sn);
    this.count += 24;
  }

  /** Lightweight hipped or pyramidal roof silhouette (4-6 triangles). */
  simpleHippedRoof(w: number, d: number, h: number, y: number, color: number, pyramidal = false, glow = 0.18) {
    const hw = w * 0.5, hd = d * 0.5, topY = y + h;
    if (pyramidal || w <= d * 1.15) {
      this.tri(-hw, y, hd, hw, y, hd, 0, topY, 0, color, glow);
      this.tri(hw, y, hd, hw, y, -hd, 0, topY, 0, color, glow);
      this.tri(hw, y, -hd, -hw, y, -hd, 0, topY, 0, color, glow);
      this.tri(-hw, y, -hd, -hw, y, hd, 0, topY, 0, color, glow);
      return;
    }
    const rx = Math.max(0.2, hw - hd * 0.6);
    this.quad(-hw, y, hd, hw, y, hd, rx, topY, 0, -rx, topY, 0, color, glow);
    this.quad(hw, y, -hd, -hw, y, -hd, -rx, topY, 0, rx, topY, 0, color, glow);
    this.tri(hw, y, hd, hw, y, -hd, rx, topY, 0, color, glow);
    this.tri(-hw, y, -hd, -hw, y, hd, -rx, topY, 0, color, glow);
  }

  /** Lightweight gabled roof silhouette (6 triangles). */
  simpleGableRoof(w: number, d: number, h: number, y: number, roofColor: number, trimColor: number, glow = 0.2) {
    const hw = w * 0.52, hd = d * 0.54, topY = y + h;
    this.quad(-hw, y, hd, hw, y, hd, hw, topY, 0, -hw, topY, 0, roofColor, glow);
    this.quad(hw, y, -hd, -hw, y, -hd, -hw, topY, 0, hw, topY, 0, roofColor, glow);
    this.tri(hw, y, hd, hw, y, -hd, hw, topY, 0, trimColor, glow);
    this.tri(-hw, y, -hd, -hw, y, hd, -hw, topY, 0, trimColor, glow);
  }

  templeHallFar(b: SacredBuilding) {
    const w = Math.max(4.5, b.w), d = Math.max(4.0, b.d), h = Math.max(4.5, b.h);
    const seed = b.seed ?? 0.5;
    const doubleRoof = h >= 13 && w * d >= 300;
    const roofColor = seed < 0.7 ? KAWARA_DARK : KAWARA_SLATE;
    const wallH = h * (doubleRoof ? 0.52 : 0.58);
    this.wallBox(w * 0.78, wallH + SKIRT, d * 0.74, 0, (wallH - SKIRT) * 0.5, 0, WOOD_HINOKI, 0.14);
    if (doubleRoof) {
      this.simpleHippedRoof(w * 1.06, d * 1.06, h * 0.18, wallH, roofColor, false, 0.18);
      this.wallBox(w * 0.58, h * 0.16, d * 0.5, 0, wallH + h * 0.16, 0, PLASTER_WARM, 0.16);
      this.simpleHippedRoof(w * 0.84, d * 0.84, h * 0.25, wallH + h * 0.23, roofColor, false, 0.2);
    } else {
      this.simpleHippedRoof(w * 1.08, d * 1.08, Math.max(1.5, h - wallH), wallH, roofColor, w / d < 1.15 && w < 10, 0.18);
    }
  }

  shrineHallFar(b: SacredBuilding, vermilion: boolean) {
    const w = Math.max(3.6, b.w), d = Math.max(3.2, b.d), h = Math.max(4.2, b.h);
    const seed = b.seed ?? 0.5;
    const wall = vermilion ? VERMILION : (seed < 0.5 ? PLASTER_WARM : WOOD_HINOKI);
    const roofTone = vermilion
      ? (seed < 0.45 ? COPPER_GREEN : KAWARA_DARK)
      : (seed < 0.55 ? BARK_ROOF : COPPER_GREEN);
    const trim = vermilion ? VERMILION : WOOD_HINOKI;
    const wallH = h * 0.54;
    const glow = vermilion ? 0.38 : 0.2;
    this.wallBox(w * 0.82, wallH + SKIRT, d * 0.78, 0, (wallH - SKIRT) * 0.5, 0, wall, glow * 0.8);
    this.simpleGableRoof(w * 1.1, d * 1.12, Math.max(1.6, h - wallH), wallH, roofTone, trim, glow * 0.6);
  }

  pagodaFar(b: SacredBuilding) {
    const side = Math.max(4.5, Math.min(16, (b.w + b.d) * 0.5));
    const h = Math.max(14, b.h);
    const storeys = h >= 24 ? 5 : 3;
    const spire = h * 0.23;
    const base = 1.1;
    const step = (h - spire - base) / storeys;
    const body = (b.seed ?? 0) > 0.55 ? VERMILION : WOOD_DARK;
    this.wallBox(side * 1.1, base + SKIRT, side * 1.1, 0, (base - SKIRT) * 0.5, 0, STONE, 0.15);
    let y = base;
    for (let i = 0; i < storeys; i++) {
      const t = i / Math.max(1, storeys - 1);
      const s = side * (0.64 - 0.18 * t);
      const bodyH = step * 0.56, roofH = step * 0.44;
      this.wallBox(s, bodyH, s, 0, y + bodyH * 0.5, 0, body, 0.4);
      this.simpleHippedRoof(s * 2.02, s * 2.02, roofH, y + bodyH, KAWARA_DARK, true, 0.25);
      y += step;
    }
    const mastW = Math.max(0.28, side * 0.045);
    this.wallBox(mastW, spire, mastW, 0, y + spire * 0.5, 0, BRONZE, 0.5);
  }

  gateFar(b: SacredBuilding) {
    const w = Math.max(4.5, b.w), d = Math.max(3.2, b.d), h = Math.max(5.0, b.h);
    const vermilion = (b.seed ?? 0) > 0.62;
    const twoStorey = h >= 8.5;
    const pillar = vermilion ? VERMILION : WOOD_DARK;
    const glow = vermilion ? 0.42 : 0.22;
    const deck = twoStorey ? h * 0.44 : h * 0.58;
    this.wallBox(w * 0.86, deck + SKIRT, d * 0.72, 0, (deck - SKIRT) * 0.5, 0, pillar, glow * 0.9);
    if (twoStorey) {
      this.simpleHippedRoof(w * 1.12, d * 1.12, h * 0.14, deck - 0.25, KAWARA_DARK, false, 0.2);
      const upperBase = deck + h * 0.06;
      const upperH = h * 0.22;
      this.wallBox(w * 0.74, upperH, d * 0.58, 0, upperBase + upperH * 0.5, 0, vermilion ? PLASTER : PLASTER_WARM, glow * 0.8);
      this.simpleHippedRoof(w * 1.05, d * 1.05, Math.max(1.5, h - upperBase - upperH), upperBase + upperH, KAWARA_DARK, false, 0.22);
    } else {
      this.simpleHippedRoof(w * 1.14, d * 1.14, Math.max(1.4, h - deck), deck, KAWARA_DARK, false, 0.2);
    }
  }

  toriiFar(b: SacredBuilding, stone: boolean) {
    const w = Math.max(2.6, Math.min(26, b.w));
    const h = Math.max(3.0, Math.min(24, b.h || w * 0.95));
    const main = stone ? STONE_PALE : VERMILION;
    const cap = stone ? STONE : KAWARA_DARK;
    const glow = stone ? 0.18 : 0.45;
    const r = Math.min(0.85, Math.max(0.14, w * 0.055));
    const span = w * 0.34;
    for (const side of [-1, 1]) {
      this.wallBox(r * 2.1, h * 0.9 + SKIRT, r * 2.1, side * span, (h * 0.9 - SKIRT) * 0.5, 0, main, glow);
    }
    this.box(w * 1.1, Math.max(0.24, h * 0.09), r * 2.6, 0, h * 0.94, 0, cap, 0.22);
  }

  *buildSteps(records: readonly SacredBuilding[], ground: (x: number, z: number) => number, ownBuffers = false, detail: SacredDetail = 'full'): Generator<void, THREE.BufferGeometry | null> {
    this.count = 0;
    let completed = 0;
    for (const b of records) {
      const y = ground(b.x, b.z);
      this.setFrame(b.x, y, b.z, b.angle);
      if (detail === 'far') {
        switch (b.kind) {
          case SACRED.temple: this.templeHallFar(b); break;
          case SACRED.shrine: this.shrineHallFar(b, false); break;
          case SACRED.shrineVermilion: this.shrineHallFar(b, true); break;
          case SACRED.pagoda: this.pagodaFar(b); break;
          case SACRED.gate: this.gateFar(b); break;
          case SACRED.torii: this.toriiFar(b, false); break;
          case SACRED.toriiStone: this.toriiFar(b, true); break;
        }
      } else {
        switch (b.kind) {
          case SACRED.temple: this.templeHall(b); break;
          case SACRED.shrine: this.shrineHall(b, false); break;
          case SACRED.shrineVermilion: this.shrineHall(b, true); break;
          case SACRED.pagoda: this.pagoda(b); break;
          case SACRED.gate: this.gate(b); break;
          case SACRED.torii: this.torii(b, false); break;
          case SACRED.toriiStone: this.torii(b, true); break;
        }
      }
      if (++completed % 8 === 0) yield;
    }
    if (!this.count) return null;
    // City blocks keep only their used vertices while the next block reuses the scratch arrays.
    const range = ownBuffers ? 'slice' : 'subarray';
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.pos[range](0, this.count * 3), 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(this.nrm[range](0, this.count * 3), 3));
    geometry.setAttribute('aSurfaceIndex', new THREE.BufferAttribute(this.surfaces[range](0, this.count), 1));
    geometry.computeBoundingBox();
    // Three also measures the box for its sphere. Reuse the centre already computed above.
    const sphere = new THREE.Sphere();
    geometry.boundingBox!.getCenter(sphere.center);
    const { x, y, z } = sphere.center;
    let radiusSq = 0;
    const positions = this.pos;
    for (let i = 0; i < this.count * 3; i += 3) {
      const dx = x - positions[i], dy = y - positions[i + 1], dz = z - positions[i + 2];
      radiusSq = Math.max(radiusSq, dx * dx + dy * dy + dz * dz);
    }
    sphere.radius = Math.sqrt(radiusSq);
    geometry.boundingSphere = sphere;
    return geometry;
  }
}

export function buildSacredGeometry(records: readonly SacredBuilding[], ground: (x: number, z: number) => number, detail: SacredDetail = 'full') {
  return finishSteps(new SacredBuilder().buildSteps(records, ground, false, detail));
}

/** Keep whole buildings together so a view or a shadow pass can cull distant city blocks. */
export function* buildSacredBlockSteps(records: readonly SacredBuilding[], ground: (x: number, z: number) => number, material: THREE.Material) {
  const blocks = new Map<string, SacredBuilding[]>();
  for (const building of records) {
    const key = `${Math.floor(building.x / 1000)},${Math.floor(building.z / 1000)}`;
    const block = blocks.get(key);
    if (block) block.push(building);
    else blocks.set(key, [building]);
  }
  const group = new THREE.Group();
  const builder = new SacredBuilder();
  for (const block of blocks.values()) {
    const geometry = yield* builder.buildSteps(block, ground, true, 'full');
    if (geometry) group.add(new THREE.Mesh(geometry, material));
    yield;
  }
  return group;
}

export interface SacredBlockBuffer {
  pos: Float32Array;
  nrm: Float32Array;
  surfaces: Uint8Array;
  box: [number, number, number, number, number, number];
  sphere: [number, number, number, number];
}

export interface SacredBlockBuffersResult {
  blocks: SacredBlockBuffer[];
  palette: Float32Array;
  paletteCount: number;
}

/** Build flat typed-array buffers for all sacred blocks (worker-safe, zero DOM/WebGL). */
export function buildSacredBlockBuffers(
  records: readonly SacredBuilding[],
  ground: (x: number, z: number) => number,
): SacredBlockBuffersResult {
  const grouped = new Map<string, SacredBuilding[]>();
  for (const building of records) {
    const key = `${Math.floor(building.x / 1000)},${Math.floor(building.z / 1000)}`;
    const list = grouped.get(key);
    if (list) list.push(building);
    else grouped.set(key, [building]);
  }
  const blocks: SacredBlockBuffer[] = [];
  const builder = new SacredBuilder();
  for (const list of grouped.values()) {
    const steps = builder.buildSteps(list, ground, true, 'full');
    let geometry: THREE.BufferGeometry | null;
    for (;;) {
      const s = steps.next();
      if (s.done) { geometry = s.value; break; }
    }
    if (!geometry) continue;
    const pos = geometry.getAttribute('position').array as Float32Array;
    const nrm = geometry.getAttribute('normal').array as Float32Array;
    const surfaces = geometry.getAttribute('aSurfaceIndex').array as Uint8Array;
    const b = geometry.boundingBox!;
    const sp = geometry.boundingSphere!;
    blocks.push({
      pos,
      nrm,
      surfaces,
      box: [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z],
      sphere: [sp.center.x, sp.center.y, sp.center.z, sp.radius],
    });
  }
  return {
    blocks,
    palette: surfaceUniform.value.slice(0, surfaceCount * 4),
    paletteCount: surfaceCount,
  };
}

/** Reassemble worker-built sacred block buffers on the main thread and merge any new surface palette entries. */
export function groupFromSacredBlockBuffers(
  data: SacredBlockBuffersResult,
  material: THREE.Material,
): THREE.Group {
  const remap = new Uint8Array(data.paletteCount);
  for (let i = 0; i < data.paletteCount; i++) {
    const r = data.palette[i * 4];
    const g = data.palette[i * 4 + 1];
    const b = data.palette[i * 4 + 2];
    const glow = Math.fround(data.palette[i * 4 + 3]);
    // Match against existing canonical palette swatches so main-thread and worker share indices.
    let colorIdx = -1;
    for (let p = 0; p < palette.length; p++) {
      const rgb = palette[p].rgb;
      if (Math.abs(rgb[0] - r) < 1e-5 && Math.abs(rgb[1] - g) < 1e-5 && Math.abs(rgb[2] - b) < 1e-5) {
        colorIdx = p;
        break;
      }
    }
    if (colorIdx < 0) colorIdx = swatch(r, g, b);
    remap[i] = surfaceIndex(colorIdx, glow);
  }
  let needsRemap = false;
  for (let i = 0; i < data.paletteCount; i++) {
    if (remap[i] !== i) { needsRemap = true; break; }
  }
  const group = new THREE.Group();
  for (const block of data.blocks) {
    if (needsRemap) {
      for (let i = 0; i < block.surfaces.length; i++) block.surfaces[i] = remap[block.surfaces[i]];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(block.pos, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(block.nrm, 3));
    geometry.setAttribute('aSurfaceIndex', new THREE.BufferAttribute(block.surfaces, 1));
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(block.box[0], block.box[1], block.box[2]),
      new THREE.Vector3(block.box[3], block.box[4], block.box[5]),
    );
    geometry.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(block.sphere[0], block.sphere[1], block.sphere[2]),
      block.sphere[3],
    );
    group.add(new THREE.Mesh(geometry, material));
  }
  return group;
}

export interface SacredLodController {
  group: THREE.Group;
  updateLod(eye: { x: number; y: number; z: number }, options?: SacredLodOptions): boolean;
}

/**
 * Build spatially clustered 1 km sacred blocks with paired full-detail and far-silhouette meshes
 * sharing the same material so distant temples/shrines cut ~95% of triangles with zero extra draw calls.
 */
export function* buildSacredLodSteps(
  records: readonly SacredBuilding[],
  ground: (x: number, z: number) => number,
  material: THREE.Material,
): Generator<void, SacredLodController> {
  const blocks = new Map<string, SacredBuilding[]>();
  for (const building of records) {
    const key = `${Math.floor(building.x / 1000)},${Math.floor(building.z / 1000)}`;
    const block = blocks.get(key);
    if (block) block.push(building);
    else blocks.set(key, [building]);
  }
  const group = new THREE.Group();
  const builder = new SacredBuilder();
  const pairs: { near: THREE.Mesh; far: THREE.Mesh; x: number; y: number; z: number; isFar: boolean }[] = [];
  for (const block of blocks.values()) {
    const nearGeo = yield* builder.buildSteps(block, ground, true, 'full');
    if (!nearGeo) continue;
    yield;
    const farGeo = yield* builder.buildSteps(block, ground, true, 'far');
    if (!farGeo) {
      group.add(new THREE.Mesh(nearGeo, material));
      continue;
    }
    const near = new THREE.Mesh(nearGeo, material);
    const far = new THREE.Mesh(farGeo, material);
    near.visible = false;
    far.visible = true;
    const c = nearGeo.boundingSphere!.center;
    group.add(near, far);
    pairs.push({ near, far, x: c.x, y: c.y, z: c.z, isFar: true });
    yield;
  }
  let lastKey = '';
  return {
    group,
    updateLod(eye: { x: number; y: number; z: number }, options?: SacredLodOptions) {
      const tier: QualityTier = options?.tier ?? 4;
      const focalPixels = options?.focalPixels ?? DEFAULT_FOCAL_PIXELS;
      const key = `${Math.round(eye.x / 12)},${Math.round(eye.y / 12)},${Math.round(eye.z / 12)},${tier},${Math.round(focalPixels / 16)}`;
      if (key === lastKey) return false;
      lastKey = key;
      const budget = buildingLodBudgetForTier(tier);
      const groundY = options?.groundY ?? ground(eye.x, eye.z);
      const alt = Math.max(0, eye.y - groundY);
      let changed = false;
      for (let i = 0; i < pairs.length; i++) {
        const p = pairs[i];
        const dist3d = Math.hypot(p.x - eye.x, p.y - eye.y, p.z - eye.z);
        const nextFar = selectSacredFarLod(p.isFar, dist3d, alt, focalPixels, budget);
        if (nextFar === p.isFar) continue;
        p.isFar = nextFar;
        p.near.visible = !nextFar;
        p.far.visible = nextFar;
        changed = true;
      }
      return changed;
    },
  };
}

type Boundary = Awaited<ReturnType<typeof boundaryUniforms>>;

/** Shared lighting & shadow material for procedural shrine and temple architecture. */
export function sacredMaterial(env: Env, boundary?: Boundary) {
  return new THREE.ShaderMaterial({
    uniforms: { ...env, ...boundary, uSacredSurfaces: surfaceUniform },
    vertexShader: /* glsl */ `
      attribute float aSurfaceIndex;
      uniform vec4 uSacredSurfaces[${surfaceCapacity}];
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vGlow;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vec4 surface = uSacredSurfaces[int(aSurfaceIndex)];
        vColor = surface.rgb;
        vGlow = surface.a;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${boundary ? HOME_BOUNDARY : ''}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vGlow;
      void main(){
        ${boundary ? 'if(owner(vWorld.xz)==0)discard;' : ''}
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        vec3 col = shade(seasonalSurface(vColor, n, vWorld), n, vWorld, sh);
        float up = clamp(n.y * -.5 + .75, .35, 1.);
        vec3 flood = vColor * vec3(1., .86, .66) * vGlow * up * 1.45;
        vec3 emit = flood * uCity;
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(col, emit, vWorld), emit, vWorld), 1.);
      }
    `,
  });
}
