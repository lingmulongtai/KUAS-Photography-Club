export interface TreeProfileEnv {
  elevation?: number;
  normalY?: number;
  normalZ?: number;
  evergreen?: number | null;
}

export interface TreeProfile {
  cedar: boolean;
  deciduous: number;
  width: number;
  height: number;
  aspect: number;
  lean: number;
  crown: number;
  tint: readonly [number, number, number];
}

const CEDAR_PALETTES: readonly (readonly [number, number, number])[] = [
  [0.14, 0.25, 0.17],
  [0.19, 0.3, 0.2],
  [0.23, 0.32, 0.18],
];
const BROADLEAF_PALETTES: readonly (readonly [number, number, number])[] = [
  [0.24, 0.36, 0.16],
  [0.31, 0.41, 0.19],
  [0.2, 0.33, 0.22],
  [0.34, 0.38, 0.18],
];

const clamp01 = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

function gridHash(a: number, b: number, saltOffset: number): number {
  const n = Math.sin(a * 127.1 + b * 311.7 + saltOffset) * 43758.5453;
  return n - Math.floor(n);
}

function gridNoise(x: number, z: number, invCell: number, saltOffset: number): number {
  const fx = x * invCell, fz = z * invCell;
  const ix = Math.floor(fx), iz = Math.floor(fz);
  const dx = fx - ix, dz = fz - iz;
  const u = dx * dx * (3 - 2 * dx), v = dz * dz * (3 - 2 * dz);
  const a = gridHash(ix, iz, saltOffset) * (1 - u) + gridHash(ix + 1, iz, saltOffset) * u;
  const b = gridHash(ix, iz + 1, saltOffset) * (1 - u) + gridHash(ix + 1, iz + 1, saltOffset) * u;
  return a * (1 - v) + b * v;
}

function traitHash(base: number, salt: number): number {
  const n = Math.sin(base + salt * 37.719) * 43758.5453;
  return n - Math.floor(n);
}

/**
 * Ecological evergreen share in [0.06, 0.94] across Kyoto slopes.
 * Uses JAXA LULC forest-biome data when present, or coherent conifer plantation
 * stands modulated by ridge elevation, north-facing aspect (-Z), and steepness.
 */
export function evergreenShare(
  x: number,
  z: number,
  elevationM?: number,
  slopeY?: number,
  aspectZ?: number,
  mappedEvergreen?: number | null,
): number {
  const grove = gridNoise(x, z, 1 / 220, 53.3) * 0.72 + gridNoise(x, z, 1 / 75, 106.6) * 0.28;
  if (mappedEvergreen !== undefined && mappedEvergreen !== null && Number.isFinite(mappedEvergreen)) {
    return Math.max(0.06, Math.min(0.94, 0.82 * clamp01(mappedEvergreen) + 0.18 * grove));
  }
  let share = 0.14 + grove * 0.34;
  if (elevationM !== undefined && Number.isFinite(elevationM)) {
    share += smoothstep(180, 580, elevationM) * 0.34;
  }
  if (aspectZ !== undefined && Number.isFinite(aspectZ)) {
    share += aspectZ < 0 ? clamp01(-aspectZ * 1.4) * 0.12 : -clamp01(aspectZ * 1.4) * 0.10;
  }
  if (slopeY !== undefined && Number.isFinite(slopeY) && slopeY < 0.82) {
    share += 0.06;
  }
  return Math.max(0.06, Math.min(0.94, share));
}

/** Zero-allocation profile filler for chunk planting hot loops. */
export function fillTreeProfile(
  x: number,
  z: number,
  elevation: number | undefined,
  normalY: number | undefined,
  normalZ: number | undefined,
  evergreen: number | null | undefined,
  out: TreeProfile,
): TreeProfile {
  const base = x * 12.9898 + z * 78.233;
  const cedar = traitHash(base, 1) < evergreenShare(x, z, elevation, normalY, normalZ, evergreen);
  const palettes = cedar ? CEDAR_PALETTES : BROADLEAF_PALETTES;
  out.cedar = cedar;
  out.deciduous = cedar ? 0 : 0.75 + traitHash(base, 8) * 0.25;
  out.width = 0.72 + traitHash(base, 2) * 0.65;
  out.height = 0.72 + traitHash(base, 3) * 0.5;
  out.aspect = 0.78 + traitHash(base, 4) * 0.46;
  out.lean = (traitHash(base, 5) - 0.5) * 0.22;
  out.crown = 0.72 + traitHash(base, 6) * 0.58;
  out.tint = palettes[Math.floor(traitHash(base, 7) * palettes.length)];
  return out;
}

/** Stable, independent traits avoid correlating small trees with one species. */
export function treeProfile(x: number, z: number, env?: TreeProfileEnv): TreeProfile {
  return fillTreeProfile(x, z, env?.elevation, env?.normalY, env?.normalZ, env?.evergreen, {
    cedar: false,
    deciduous: 0,
    width: 1,
    height: 1,
    aspect: 1,
    lean: 0,
    crown: 1,
    tint: BROADLEAF_PALETTES[0],
  });
}

/** Low-frequency stand density creates small clearings without removing distant coverage. */
export function standDensity(x: number, z: number) {
  return 0.58 + 0.42 * gridNoise(x, z, 1 / 65, 0);
}
