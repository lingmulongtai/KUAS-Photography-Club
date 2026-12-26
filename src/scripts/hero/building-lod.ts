import type { QualityTier } from './adaptive-quality.ts';
import type { BoxBuilding } from './buildings-data.ts';
import type { PlacedHouse } from './panorama-blocks.ts';

/**
 * Pure building LOD policy, far-block row clustering, and polygon footprint simplification.
 * Kept free of Three.js runtime dependencies so every threshold and hysteresis rule can be
 * unit-tested directly under Node.
 */

export type RoofLod = 'stepped' | 'pitched' | 'far';

export interface BuildingLodBudget {
  tier: QualityTier;
  /** Max horizontal distance (metres) for stepped roofs at ground level (focalPixels = 1000). */
  steppedNear: number;
  /** Altitude AGL (metres) above which stepped roof stairs are sub-pixel and fall back to pitched roofs. */
  steppedMaxAlt: number;
  /** Distance (metres) beyond which a chunk switches to 6-tri far boxes + simplified polys (focalPixels = 1000). */
  farDistance: number;
  /** Multiplier pulling farDistance slightly closer at high aerial altitude (metres per metre AGL). */
  farAltScale: number;
  /** Distance (metres) within which sacred building blocks render full colonnade/curved-roof geometry. */
  sacredNear: number;
  /** Altitude AGL (metres) above which sacred blocks transition earlier to silhouette far LOD. */
  sacredMaxAlt: number;
  /** Radius (metres) for mid-range facade & rooftop details (pillars, parapets, AC units). */
  detailMid: number;
  /** Radius (metres) for close-range facade details (floor ledges, balconies). */
  detailNear: number;
  /** Altitude AGL (metres) above which close-range balconies/ledges hide as sub-pixel. */
  detailNearMaxAlt: number;
  /** Altitude AGL (metres) above which mid-range details shrink rapidly. */
  detailMidMaxAlt: number;
  /** Distance (zoom-12 tiles, ~8 km each) beyond which regional neighborhoods use 6-tri far boxes. */
  neighborhoodFarTiles: number;
}

export const DEFAULT_FOCAL_PIXELS = 1000;
export const MIN_FOCAL_MULTIPLIER = 0.55;
export const MAX_FOCAL_MULTIPLIER = 1.3;
export const LOD_HYSTERESIS_RATIO = 0.15;
export const LOD_ALT_HYSTERESIS_M = 16;

const BUILDING_LOD_BUDGETS: readonly BuildingLodBudget[] = [
  {
    tier: 0,
    steppedNear: 0,
    steppedMaxAlt: 95,
    farDistance: 360,
    farAltScale: 0.75,
    sacredNear: 450,
    sacredMaxAlt: 160,
    detailMid: 420,
    detailNear: 190,
    detailNearMaxAlt: 90,
    detailMidMaxAlt: 190,
    neighborhoodFarTiles: 0.85,
  },
  {
    tier: 1,
    steppedNear: 180,
    steppedMaxAlt: 135,
    farDistance: 720,
    farAltScale: 0.7,
    sacredNear: 560,
    sacredMaxAlt: 240,
    detailMid: 480,
    detailNear: 210,
    detailNearMaxAlt: 140,
    detailMidMaxAlt: 290,
    neighborhoodFarTiles: 1.4,
  },
  {
    tier: 2,
    steppedNear: 260,
    steppedMaxAlt: 165,
    farDistance: 1200,
    farAltScale: 0.65,
    sacredNear: 700,
    sacredMaxAlt: 340,
    detailMid: 560,
    detailNear: 240,
    detailNearMaxAlt: 210,
    detailMidMaxAlt: 420,
    neighborhoodFarTiles: 2.1,
  },
  {
    tier: 3,
    steppedNear: 350,
    steppedMaxAlt: 220,
    farDistance: 1500,
    farAltScale: 0.55,
    sacredNear: 900,
    sacredMaxAlt: 480,
    detailMid: 700,
    detailNear: 300,
    detailNearMaxAlt: 320,
    detailMidMaxAlt: 600,
    neighborhoodFarTiles: 3.0,
  },
  {
    tier: 4,
    steppedNear: 480,
    steppedMaxAlt: 320,
    farDistance: 1900,
    farAltScale: 0.45,
    sacredNear: 1150,
    sacredMaxAlt: 650,
    detailMid: 900,
    detailNear: 400,
    detailNearMaxAlt: 450,
    detailMidMaxAlt: 800,
    neighborhoodFarTiles: 4.2,
  },
];

export function buildingLodBudgetForTier(tier: QualityTier): BuildingLodBudget {
  return BUILDING_LOD_BUDGETS[Math.max(0, Math.min(4, tier)) as QualityTier];
}

function focalMultiplier(focalPixels: number): number {
  if (!Number.isFinite(focalPixels) || focalPixels <= 0) return 1;
  return Math.max(MIN_FOCAL_MULTIPLIER, Math.min(MAX_FOCAL_MULTIPLIER, focalPixels / DEFAULT_FOCAL_PIXELS));
}

/**
 * Effective horizontal radius for stepped roofs, scaled by screen focal length
 * (capped at 1.30x to prevent HiDPI physical-pixel inflation) and attenuated at aerial altitude
 * where roof steps become sub-pixel.
 */
export function effectiveSteppedRadius(
  altitudeAgl: number,
  focalPixels: number,
  budget: BuildingLodBudget,
  currentlyStepped: boolean,
): number {
  const alt = Math.max(0, altitudeAgl);
  const altLimit = budget.steppedMaxAlt + (currentlyStepped ? LOD_ALT_HYSTERESIS_M : 0);
  if (alt >= altLimit) return 0;
  const altFactor = Math.max(0, 1 - (alt / altLimit) * 0.72);
  const hyst = currentlyStepped ? 1 + LOD_HYSTERESIS_RATIO : 1;
  return budget.steppedNear * focalMultiplier(focalPixels) * altFactor * hyst;
}

/**
 * Effective distance beyond which a chunk switches to its compact 6-tri far representation.
 * Includes hysteresis so flying near the boundary never oscillates.
 */
export function effectiveFarDistance(
  altitudeAgl: number,
  focalPixels: number,
  budget: BuildingLodBudget,
  currentlyFar: boolean,
): number {
  const alt = Math.max(0, altitudeAgl);
  // Above the rooftops the basin fills the view. Pull the pitched-roof ring
  // in twice as quickly above 100 m AGL, keeping the same entry/exit band.
  const heightPenalty = Math.min(alt, 700) + Math.min(600, Math.max(0, alt - 100));
  const base = Math.max(
    budget.tier >= 3 ? 650 : budget.tier === 0 ? 280 : 450,
    budget.farDistance * focalMultiplier(focalPixels) - heightPenalty * budget.farAltScale,
  );
  return currentlyFar ? base * (1 - LOD_HYSTERESIS_RATIO) : base;
}

// The classic renderer's lightweight stepped roofs retain the walk-mode
// silhouette range. The voxel renderer's five-step mesh is much more expensive.
const CLASSIC_WALK_BUDGET = { ...BUILDING_LOD_BUDGETS[0], steppedNear: 240, farDistance: 1000 };

/** Select roof LOD ('stepped' | 'pitched' | 'far') for a chunk with hysteresis. */
export function selectRoofLod(
  current: RoofLod,
  horizDist: number,
  dist3d: number,
  altitudeAgl: number,
  focalPixels: number,
  budget: BuildingLodBudget,
  allowFar = true,
  style: 'classic' | 'voxel' = 'classic',
): RoofLod {
  const classicWalk = style === 'classic' && budget.tier === 0;
  if (allowFar) {
    let farThreshold = effectiveFarDistance(altitudeAgl, focalPixels, budget, current === 'far');
    if (classicWalk) {
      // Taper the extra walking range out continuously before bird altitude.
      const walk = Math.max(0, 1 - Math.max(0, altitudeAgl) / budget.steppedMaxAlt);
      const walkFar = effectiveFarDistance(altitudeAgl, focalPixels, CLASSIC_WALK_BUDGET, current === 'far');
      farThreshold += walk * (walkFar - farThreshold);
    }
    if (dist3d > farThreshold) return 'far';
  }
  const steppedRadius = effectiveSteppedRadius(
    altitudeAgl, focalPixels, classicWalk ? CLASSIC_WALK_BUDGET : budget, current === 'stepped',
  );
  if (steppedRadius > 0 && horizDist < steppedRadius) return 'stepped';
  return 'pitched';
}

/** Select whether a chunk's flat boxes + polygons should use its compact far LOD. */
export function selectChunkFarLod(
  currentlyFar: boolean,
  dist3d: number,
  altitudeAgl: number,
  focalPixels: number,
  budget: BuildingLodBudget,
  allowFar = true,
): boolean {
  if (!allowFar) return false;
  return dist3d > effectiveFarDistance(altitudeAgl, focalPixels, budget, currentlyFar);
}

/** Select whether a sacred-building block should render its far silhouette LOD. */
export function selectSacredFarLod(
  currentlyFar: boolean,
  dist3d: number,
  altitudeAgl: number,
  focalPixels: number,
  budget: BuildingLodBudget,
): boolean {
  const alt = Math.max(0, altitudeAgl);
  const altAtten = Math.max(0.32, 1 - Math.min(1, alt / Math.max(1, budget.sacredMaxAlt)) * 0.68);
  const base = Math.max(240, budget.sacredNear * focalMultiplier(focalPixels) * altAtten);
  const threshold = currentlyFar ? base * (1 - LOD_HYSTERESIS_RATIO) : base;
  return dist3d > threshold;
}

/** Compute dynamic squared radii for mid (pillars/rooftops) and near (balconies/ledges) facade details. */
export function selectDetailRadiiSq(
  altitudeAgl: number,
  focalPixels: number,
  budget: BuildingLodBudget,
  quality: number,
): { midSq: number; nearSq: number } {
  const alt = Math.max(0, altitudeAgl);
  const fScale = focalMultiplier(focalPixels);
  const qScale = quality > 0.75 ? 1 : 0.7;

  const midBase = budget.detailMid * fScale * qScale;
  const midAltFactor = alt >= budget.detailMidMaxAlt ? 0 : Math.max(0.25, 1 - (alt / budget.detailMidMaxAlt) * 0.75);
  const mid = midBase * midAltFactor;

  const nearBase = budget.detailNear * fScale * qScale;
  const nearAltFactor = alt >= budget.detailNearMaxAlt ? 0 : Math.max(0, 1 - (alt / budget.detailNearMaxAlt) * 0.85);
  const near = nearBase * nearAltFactor;

  return { midSq: mid * mid, nearSq: near * near };
}

/**
 * Chain-merge adjoining low-rise houses along the same street block for distant far-LOD chunks.
 * Streets (>= 4 m) and courtyards stay open because gaps > 2.6 m and low fill ratios (< 0.72) are rejected.
 */
export function mergeFarBlockHouses(
  houses: readonly PlacedHouse[],
  protectedBuilding: (house: BoxBuilding) => boolean,
): PlacedHouse[] {
  const result: PlacedHouse[] = [];
  const cells = new Map<string, number[]>();
  for (const house of houses) {
    const b = house.b;
    if (
      b.h > 14 ||
      b.w > 28 ||
      b.d > 18 ||
      b.w * b.d > 260 ||
      (b.kind >> 2) > 2 ||
      protectedBuilding(b)
    ) {
      result.push(house);
      continue;
    }
    const cx = Math.floor(b.x / 32);
    const cz = Math.floor(b.z / 32);
    let joined = false;
    outer: for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const row = cells.get(`${cx + dx},${cz + dz}`);
        if (!row) continue;
        for (let i = 0; i < row.length; i++) {
          const idx = row[i];
          const a = result[idx];
          const first = a.b;
          if (
            (first.kind & 3) !== (b.kind & 3) ||
            Math.abs(a.y - house.y) > 2.5 ||
            Math.abs(first.h - b.h) > 3.2
          ) {
            continue;
          }
          const diff = b.angle - first.angle;
          const par = Math.abs(Math.cos(diff));
          const sk = Math.abs(Math.sin(diff));
          if (par < 0.94 && sk < 0.94) continue;
          const cos = Math.cos(first.angle);
          const sin = Math.sin(first.angle);
          const rx = b.x - first.x;
          const rz = b.z - first.z;
          const along = rx * cos + rz * sin;
          const across = rz * cos - rx * sin;
          const hw = (b.w * par + b.d * sk) * 0.5;
          const hd = (b.d * par + b.w * sk) * 0.5;
          if (Math.abs(along) > first.w * 0.5 + hw + 2.6 || Math.abs(across) > first.d * 0.5 + hd + 2.6) {
            continue;
          }
          const left = Math.min(-first.w * 0.5, along - hw);
          const right = Math.max(first.w * 0.5, along + hw);
          const back = Math.min(-first.d * 0.5, across - hd);
          const front = Math.max(first.d * 0.5, across + hd);
          const nw = right - left;
          const nd = front - back;
          const area = first.w * first.d + b.w * b.d;
          if (nw > 48 || nd > 26 || nw * nd * 0.72 > area) continue;
          const ox = (left + right) * 0.5;
          const oz = (back + front) * 0.5;
          const wt = (b.w * b.d) / area;
          const swapped = nd > nw;
          result[idx] = {
            b: {
              ...first,
              x: first.x + ox * cos - oz * sin,
              z: first.z + ox * sin + oz * cos,
              w: swapped ? nd : nw,
              d: swapped ? nw : nd,
              angle: swapped ? first.angle + Math.PI * 0.5 : first.angle,
              h: first.h + (b.h - first.h) * wt,
            },
            y: a.y + (house.y - a.y) * wt,
            seed: a.seed,
            roofSource: a.roofSource ?? first,
          };
          if (Math.max(nw, nd) > 40) row.splice(i, 1);
          joined = true;
          break outer;
        }
      }
    }
    if (!joined) {
      const idx = result.push(house) - 1;
      const key = `${cx},${cz}`;
      let row = cells.get(key);
      if (!row) cells.set(key, (row = []));
      row.push(idx);
    }
  }
  return result;
}

export interface PolyFarClassification {
  cx: number;
  cz: number;
  w: number;
  d: number;
  angle: number;
  area: number;
  fillRatio: number;
  /** True when an oriented bounding box faithfully represents the footprint at far distance. */
  compact: boolean;
}

/** Fit an oriented bounding box aligned to the polygon's longest edge and classify compactness. */
export function classifyPolyForFarLod(ring: ArrayLike<number>): PolyFarClassification {
  const m = Math.floor(ring.length / 2);
  if (m < 3) {
    return { cx: 0, cz: 0, w: 1, d: 1, angle: 0, area: 0, fillRatio: 1, compact: true };
  }
  let area2 = 0;
  let bestLen = -1;
  let bestAngle = 0;
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m;
    const ax = ring[i * 2];
    const az = ring[i * 2 + 1];
    const bx = ring[j * 2];
    const bz = ring[j * 2 + 1];
    area2 += ax * bz - bx * az;
    const len = Math.hypot(bx - ax, bz - az);
    if (len > bestLen) {
      bestLen = len;
      bestAngle = Math.atan2(bz - az, bx - ax);
    }
  }
  const area = Math.abs(area2) * 0.5;
  const cos = Math.cos(bestAngle);
  const sin = Math.sin(bestAngle);
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < m; i++) {
    const px = ring[i * 2];
    const pz = ring[i * 2 + 1];
    const u = px * cos + pz * sin;
    const v = -px * sin + pz * cos;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  const uSpan = Math.max(1, uMax - uMin);
  const vSpan = Math.max(1, vMax - vMin);
  const uMid = (uMin + uMax) * 0.5;
  const vMid = (vMin + vMax) * 0.5;
  const cx = uMid * cos - vMid * sin;
  const cz = uMid * sin + vMid * cos;
  const swapped = vSpan > uSpan;
  const w = swapped ? vSpan : uSpan;
  const d = swapped ? uSpan : vSpan;
  const angle = swapped ? bestAngle + Math.PI * 0.5 : bestAngle;
  const fillRatio = Math.min(1, area / Math.max(1, w * d));
  const compact = fillRatio >= 0.68 || w < 28;
  return { cx, cz, w, d, angle, area, fillRatio, compact };
}

function pointSegDistSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-9) return (px - ax) * (px - ax) + (pz - az) * (pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  const qx = ax + t * dx;
  const qz = az + t * dz;
  return (px - qx) * (px - qx) + (pz - qz) * (pz - qz);
}

/**
 * Simplify a closed 2D polygon ring for far extrusion using Douglas-Peucker while preserving
 * overall silhouette, winding, and a minimum vertex count of 4 (or original count if <= 4).
 */
export function simplifyFootprintRing(ring: Float32Array, tolerance = 2.4): Float32Array {
  const m = Math.floor(ring.length / 2);
  if (m <= 4 || tolerance <= 0) return ring;

  // Split the closed ring at the two farthest opposite vertices so both chains simplify symmetrically.
  let idxA = 0;
  let idxB = Math.floor(m / 2);
  let maxDistSq = -1;
  const x0 = ring[0];
  const z0 = ring[1];
  for (let i = 1; i < m; i++) {
    const dx = ring[i * 2] - x0;
    const dz = ring[i * 2 + 1] - z0;
    const d2 = dx * dx + dz * dz;
    if (d2 > maxDistSq) {
      maxDistSq = d2;
      idxA = i;
    }
  }
  maxDistSq = -1;
  const xa = ring[idxA * 2];
  const za = ring[idxA * 2 + 1];
  for (let i = 0; i < m; i++) {
    const dx = ring[i * 2] - xa;
    const dz = ring[i * 2 + 1] - za;
    const d2 = dx * dx + dz * dz;
    if (d2 > maxDistSq) {
      maxDistSq = d2;
      idxB = i;
    }
  }
  if (idxA === idxB) return ring;

  const keep = new Uint8Array(m);
  keep[idxA] = 1;
  keep[idxB] = 1;
  const tolSq = tolerance * tolerance;

  const simplifyChain = (indices: number[]) => {
    const stack: [number, number][] = [[0, indices.length - 1]];
    while (stack.length) {
      const [s, e] = stack.pop()!;
      if (e - s <= 1) continue;
      const ai = indices[s];
      const bi = indices[e];
      const ax = ring[ai * 2];
      const az = ring[ai * 2 + 1];
      const bx = ring[bi * 2];
      const bz = ring[bi * 2 + 1];
      let bestPos = -1;
      let bestD2 = -1;
      for (let k = s + 1; k < e; k++) {
        const pi = indices[k];
        const d2 = pointSegDistSq(ring[pi * 2], ring[pi * 2 + 1], ax, az, bx, bz);
        if (d2 > bestD2) {
          bestD2 = d2;
          bestPos = k;
        }
      }
      if (bestPos >= 0 && bestD2 > tolSq) {
        keep[indices[bestPos]] = 1;
        stack.push([s, bestPos], [bestPos, e]);
      }
    }
  };

  const chain1: number[] = [];
  for (let i = idxA; ; i = (i + 1) % m) {
    chain1.push(i);
    if (i === idxB) break;
  }
  const chain2: number[] = [];
  for (let i = idxB; ; i = (i + 1) % m) {
    chain2.push(i);
    if (i === idxA) break;
  }
  simplifyChain(chain1);
  simplifyChain(chain2);

  let kept = 0;
  for (let i = 0; i < m; i++) if (keep[i]) kept++;
  if (kept < 4 || kept >= m) return ring;

  const out = new Float32Array(kept * 2);
  let o = 0;
  for (let i = 0; i < m; i++) {
    if (!keep[i]) continue;
    out[o++] = ring[i * 2];
    out[o++] = ring[i * 2 + 1];
  }
  return out;
}
