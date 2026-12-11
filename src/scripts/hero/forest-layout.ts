import type { Box } from './geo';

function hash(x: number, z: number, salt: number) {
  let n = Math.imul(x, 0x1f1f1f1f) ^ Math.imul(z, 0x6c8e9cf5) ^ salt;
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return (n ^ (n >>> 16)) >>> 0;
}

export interface ForestLevel {
  level: number;
  step: number;
  treeDepth: number;
  chunkSize: number;
  inner: number;
  outer: number;
  fallbackInner: number;
  lod: number;
  spread: number;
  splitSpecies: boolean;
}

const TREE_DEPTHS = [0, 0, 1, 2, 3, 4, 5] as const;
const CHUNK_SIZES = [192, 384, 768, 1536, 3072, 6144, 12288] as const;
const LEVEL_LODS = [0, 1, 1, 2, 2, 3, 4] as const;
const LEVEL_SPREADS = [1.0, 1.25, 1.75, 2.85, 4.3, 6.2, 8.0] as const;
const SPLIT_SPECIES = [true, true, true, true, true, false, false] as const;
const DESKTOP_OUTERS = [240, 680, 1480, 3250, 6300, 12200, 60000] as const;
const MID_OUTERS = [200, 680, 1450, 3200, 6200, 12000, 60000] as const;
const LOW_OUTERS = [160, 680, 1450, 3200, 6200, 12000, 60000] as const;

export function forestFineStep(quality: number): number {
  return quality > 0.75 ? 8 : 12;
}

/** Quadtree of eye-independent forest levels: each chunk covers exactly 2x2 chunks of level - 1. */
export function forestLevels(quality: number): readonly ForestLevel[] {
  const fine = forestFineStep(quality);
  const outers = quality >= 0.95 ? DESKTOP_OUTERS : quality > 0.75 ? MID_OUTERS : LOW_OUTERS;
  return outers.map((outer, level) => ({
    level,
    step: fine * (1 << TREE_DEPTHS[level]),
    treeDepth: TREE_DEPTHS[level],
    chunkSize: CHUNK_SIZES[level],
    inner: level === 0 ? 0 : outers[level - 1],
    outer,
    fallbackInner: level <= 1 ? 0 : outers[level - 2],
    lod: LEVEL_LODS[level],
    spread: LEVEL_SPREADS[level],
    splitSpecies: SPLIT_SPECIES[level],
  }));
}

/** Stable stagger in [0.9, 1.1], matching GLSL hash12(iPos.xz) across adjacent levels. */
export function treeTransition(x: number, z: number): number {
  const fx = x * 0.1031 - Math.floor(x * 0.1031);
  const fy = z * 0.1031 - Math.floor(z * 0.1031);
  const fz = fx;
  const d = fx * (fy + 33.33) + fy * (fz + 33.33) + fz * (fx + 33.33);
  const p = ((fx + d) + (fy + d)) * (fz + d);
  return 0.9 + 0.2 * (p - Math.floor(p));
}

export function chunkBounds(chunkSize: number, cx: number, cz: number): Box {
  const x0 = cx * chunkSize, z0 = cz * chunkSize;
  return [x0, z0, x0 + chunkSize, z0 + chunkSize];
}

/** Visit every world-anchored candidate tree inside chunk (cx, cz) of a level without allocating per cell. */
export function forEachChunkCell(
  level: ForestLevel,
  cx: number,
  cz: number,
  fine: number,
  bounds: Box,
  visit: (x: number, z: number, seed: number) => void,
) {
  const step = level.step;
  const cellsPerSide = Math.round(level.chunkSize / step);
  const i0 = cx * cellsPerSide;
  const j0 = cz * cellsPerSide;
  const i1 = i0 + cellsPerSide;
  const j1 = j0 + cellsPerSide;
  const b0 = bounds[0], b1 = bounds[1], b2 = bounds[2], b3 = bounds[3];
  const treeDepth = level.treeDepth;
  for (let i = i0; i < i1; i++) {
    for (let j = j0; j < j1; j++) {
      let ix = i, iz = j;
      for (let depth = treeDepth; depth > 0; depth--) {
        const child = hash(ix, iz, depth) & 3;
        ix = 2 * ix + (child & 1);
        iz = 2 * iz + (child >>> 1);
      }
      const jitter = hash(ix, iz, 41);
      const x = (ix + 0.1 + ((jitter & 65535) / 65536) * 0.8) * fine;
      const z = (iz + 0.1 + ((jitter >>> 16) / 65536) * 0.8) * fine;
      if (x < b0 || x >= b2 || z < b1 || z >= b3) continue;
      visit(x, z, hash(ix, iz, 173) / 4294967296);
    }
  }
}

/** Each coarser cell retains one of its four children at the child's exact world position. */
export function* forestCells(eye: { x: number; z: number }, quality: number, bounds: Box) {
  const fine = forestFineStep(quality);
  const levels = forestLevels(quality);
  for (const lv of levels) {
    const step = lv.step;
    const reach = lv.outer * 1.1;
    const outerSquared = lv.outer * lv.outer;
    const innerSquared = lv.inner * lv.inner;
    const x0 = Math.floor(Math.max(eye.x - reach, bounds[0]) / step);
    const z0 = Math.floor(Math.max(eye.z - reach, bounds[1]) / step);
    const x1 = Math.ceil(Math.min(eye.x + reach, bounds[2]) / step);
    const z1 = Math.ceil(Math.min(eye.z + reach, bounds[3]) / step);
    for (let i = x0; i < x1; i++) for (let j = z0; j < z1; j++) {
      let ix = i, iz = j;
      for (let depth = lv.treeDepth; depth > 0; depth--) {
        const child = hash(ix, iz, depth) & 3;
        ix = 2 * ix + (child & 1);
        iz = 2 * iz + (child >>> 1);
      }
      const jitter = hash(ix, iz, 41);
      const x = (ix + 0.1 + ((jitter & 65535) / 65536) * 0.8) * fine;
      const z = (iz + 0.1 + ((jitter >>> 16) / 65536) * 0.8) * fine;
      if (x < bounds[0] || x >= bounds[2] || z < bounds[1] || z >= bounds[3]) continue;
      const dx = x - eye.x, dz = z - eye.z;
      const distanceSquared = dx * dx + dz * dz;
      // Stagger the transition across a stand so an entire ring never changes at once.
      const transition = treeTransition(x, z);
      const transitionSquared = transition * transition;
      if (distanceSquared >= outerSquared * transitionSquared || distanceSquared < innerSquared * transitionSquared) continue;
      yield { x, z, lod: lv.lod, level: lv.treeDepth, seed: hash(ix, iz, 173) / 4294967296 };
    }
  }
}

/** Raw sRGB aerial colours: accept mixed canopy, reject pale roofs and blue water. */
export function woodland(c: number[]) {
  const [r, g, b] = c;
  return g > r * .98 && g > b * 1.06 && g - Math.min(r, b) > .025 && (r + g + b) / 3 < .62;
}

/** Leafless / autumn canopy can be brown or neutral in the regional photo.
 * Restrict this fallback to sloping ground; buildings, roads and water are excluded separately.
 */
export function seasonalWoodland(c:number[],normalY:number) {
  const [r,g,b]=c,mean=(r+g+b)/3;
  return normalY<.97 && mean>.08&&mean<.52 && g>r*.82&&g>b*.92&&r>b*.8 && Math.max(...c)-Math.min(...c)<.22;
}
