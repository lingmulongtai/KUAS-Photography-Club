export interface TreeProfileEnv {
  elevation?: number;
  normalY?: number;
  normalZ?: number;
  evergreen?: number | null;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

function gridNoise(x: number, z: number, cell: number, salt: number) {
  const hash = (a: number, b: number) => {
    const n = Math.sin(a * 127.1 + b * 311.7 + salt * 53.3) * 43758.5453;
    return n - Math.floor(n);
  };
  const fx = x / cell, fz = z / cell;
  const ix = Math.floor(fx), iz = Math.floor(fz);
  const u = smoothstep(0, 1, fx - ix), v = smoothstep(0, 1, fz - iz);
  const a = hash(ix, iz) * (1 - u) + hash(ix + 1, iz) * u;
  const b = hash(ix, iz + 1) * (1 - u) + hash(ix + 1, iz + 1) * u;
  return a * (1 - v) + b * v;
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
  const grove = gridNoise(x, z, 220, 1) * 0.72 + gridNoise(x, z, 75, 2) * 0.28;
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

/** Stable, independent traits avoid correlating small trees with one species. */
export function treeProfile(x:number,z:number,env?:TreeProfileEnv) {
  const hash=(salt:number)=>{const n=Math.sin(x*12.9898+z*78.233+salt*37.719)*43758.5453;return n-Math.floor(n);};
  const cedar=hash(1)<evergreenShare(x,z,env?.elevation,env?.normalY,env?.normalZ,env?.evergreen);
  const palettes=cedar
    ? [[.14,.25,.17],[.19,.3,.2],[.23,.32,.18]]
    : [[.24,.36,.16],[.31,.41,.19],[.2,.33,.22],[.34,.38,.18]];
  return {
    cedar,
    deciduous: cedar ? 0 : 0.75 + hash(8) * 0.25,
    width:.72+hash(2)*.65,
    height:.72+hash(3)*.5,
    aspect:.78+hash(4)*.46,
    lean:(hash(5)-.5)*.22,
    crown:.72+hash(6)*.58,
    tint:palettes[Math.floor(hash(7)*palettes.length)],
  };
}

/** Low-frequency stand density creates small clearings without removing distant coverage. */
export function standDensity(x:number,z:number) {
  const hash=(a:number,b:number)=>{const n=Math.sin(a*127.1+b*311.7)*43758.5453;return n-Math.floor(n);};
  const fx=x/65,fz=z/65,ix=Math.floor(fx),iz=Math.floor(fz);
  const smooth=(t:number)=>t*t*(3-2*t);
  const u=smooth(fx-ix),v=smooth(fz-iz);
  const a=hash(ix,iz)*(1-u)+hash(ix+1,iz)*u;
  const b=hash(ix,iz+1)*(1-u)+hash(ix+1,iz+1)*u;
  return .58+.42*(a*(1-v)+b*v);
}
