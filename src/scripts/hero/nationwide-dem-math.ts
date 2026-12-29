import { M_PER_DEG_LAT, ORIGIN, fromLocal, toLocal } from './geo.ts';

export type NationwideDemZoom = 8 | 10 | 12 | 14;

/** Geographic clip bounds covering Japan's main archipelago and remote islands (Okinawa/Sakishima to Hokkaido/Kunashiri). */
export const JAPAN_BOUNDS = {
  minLat: 23.8,
  maxLat: 45.8,
  minLon: 122.5,
  maxLon: 146.2,
} as const;

export const DEM_NODATA_CODE = 8388608; // 2^23 (RGB 128, 0, 0)
export const WATER_MASK_LAND = 0;
export const WATER_MASK_LAKE = 128;
export const WATER_MASK_SEA = 255;

export interface TileCoord {
  x: number;
  y: number;
}

export interface TileLatLonBounds {
  north: number;
  south: number;
  west: number;
  east: number;
}

export interface TileLocalBounds {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  cx: number;
  cz: number;
  widthM: number;
  depthM: number;
  z?: number;
  tx?: number;
  ty?: number;
}

export interface DecodedDemTile {
  heights: Float32Array;
  waterMask: Uint8Array;
  waterMask128: Uint8Array;
  size: number;
  hasLand: boolean;
  hasWater: boolean;
}

export interface DemTileMeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array | Uint32Array;
  cpuHeights: Float32Array;
  gridSegments: number;
  minY: number;
  maxY: number;
  skirtDepth: number;
}

export interface QuadtreeTileDescriptor {
  key: string;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  parentKey: string | null;
  bounds: TileLocalBounds;
  distM: number;
  score: number;
  inForwardCone: boolean;
}

export interface QuadtreeLookaheadOptions {
  /** Optional world-space focus/target X (Kyoto-local metres) to shift z12/z14 selection ahead of camera. */
  focusWx?: number;
  /** Optional world-space focus/target Z (Kyoto-local metres) to shift z12/z14 selection ahead of camera. */
  focusWz?: number;
  /** Optional horizontal flight speed (m/s); above 35 m/s smoothly shifts z14/z12 selection ahead along (fwdX, fwdZ). */
  speedMps?: number;
}

const LOOKAHEAD_SPEED_MIN_MPS = 35;
const LOOKAHEAD_SPEED_FULL_MPS = 220;
const MAX_LOOKAHEAD_Z14_M = 2800;
const MAX_LOOKAHEAD_Z12_M = 8000;

function smoothstep01(t: number): number {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

const MAX_MERCATOR_LAT = 85.05112878;
const COS_ORIGIN_LAT = Math.cos((ORIGIN.lat * Math.PI) / 180);

/** Approximate physical east-west metres per Kyoto-local X unit at latitude `lat`. */
export function approxSxForLat(lat: number): number {
  const cosLat = Math.cos((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return cosLat / COS_ORIGIN_LAT;
}

/** Convert fractional Web Mercator tile Y coordinate `yFrac` at zoom `z` to WGS84 latitude in degrees. */
export function tileYToLat(yFrac: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * yFrac) / (2 ** z);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

/** Convert WGS84 latitude in degrees to fractional Web Mercator tile Y coordinate at zoom `z`. */
export function latToTileY(latDeg: number, z: number): number {
  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, latDeg));
  const rad = (clampedLat * Math.PI) / 180;
  return ((1 - Math.asinh(Math.tan(rad)) / Math.PI) * (2 ** z)) * 0.5;
}

/** Convert WGS84 `(lat, lon)` to integer Web Mercator XYZ tile coordinates at zoom `z`. */
export function latLonToTile(lat: number, lon: number, z: number): TileCoord {
  const n = 2 ** z;
  const fx = ((lon + 180) / 360) * n;
  const fy = latToTileY(lat, z);
  return {
    x: Math.max(0, Math.min(n - 1, Math.floor(fx))),
    y: Math.max(0, Math.min(n - 1, Math.floor(fy))),
  };
}

/** Convert a Web Mercator XYZ tile `(z, tx, ty)` to WGS84 north/south/west/east degrees. */
export function tileToLatLonBounds(z: number, tx: number, ty: number): TileLatLonBounds {
  const n = 2 ** z;
  const west = (tx / n) * 360 - 180;
  const east = ((tx + 1) / n) * 360 - 180;
  const north = tileYToLat(ty, z);
  const south = tileYToLat(ty + 1, z);
  return { north, south, west, east };
}

/** Convert a Web Mercator XYZ tile `(z, tx, ty)` to Kyoto-local planar bounds (`+x` east, `+z` south). */
export function tileToLocalBounds(z: number, tx: number, ty: number): TileLocalBounds {
  const { north, south, west, east } = tileToLatLonBounds(z, tx, ty);
  const nw = toLocal(north, west);
  const se = toLocal(south, east);
  const minX = nw.x;
  const maxX = se.x;
  const minZ = nw.z;
  const maxZ = se.z;
  return {
    minX,
    minZ,
    maxX,
    maxZ,
    cx: 0.5 * (minX + maxX),
    cz: 0.5 * (minZ + maxZ),
    widthM: maxX - minX,
    depthM: maxZ - minZ,
    z,
    tx,
    ty,
  };
}

/** Returns true if the Web Mercator tile `(z, tx, ty)` overlaps Japan's geographic bounds. */
export function isTileInJapan(z: number, tx: number, ty: number): boolean {
  const n = 2 ** z;
  if (tx < 0 || ty < 0 || tx >= n || ty >= n) return false;
  const { north, south, west, east } = tileToLatLonBounds(z, tx, ty);
  return (
    north >= JAPAN_BOUNDS.minLat &&
    south <= JAPAN_BOUNDS.maxLat &&
    east >= JAPAN_BOUNDS.minLon &&
    west <= JAPAN_BOUNDS.maxLon
  );
}

/**
 * Decode a single GSI DEM PNG RGB pixel to elevation in metres.
 * Returns `NaN` for the GSI NODATA sentinel `(128, 0, 0)` (`2^23`).
 */
export function decodeGsiDemRgb(r: number, g: number, b: number): number {
  const v = ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
  if (v === DEM_NODATA_CODE) return Number.NaN;
  return (v < DEM_NODATA_CODE ? v : v - 16777216) * 0.01;
}

/** Downsample a `size x size` water mask (`0`, `128`, `255`) to `128 x 128` for anti-aliased shader sampling. */
function downsampleWaterMask128(waterMask: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(128 * 128);
  if (size === 256) {
    for (let oy = 0; oy < 128; oy++) {
      const r0 = oy * 2 * 256;
      const r1 = r0 + 256;
      const dstRow = oy * 128;
      for (let ox = 0; ox < 128; ox++) {
        const c0 = ox * 2;
        out[dstRow + ox] = (waterMask[r0 + c0] + waterMask[r0 + c0 + 1] + waterMask[r1 + c0] + waterMask[r1 + c0 + 1] + 2) >> 2;
      }
    }
    return out;
  }
  if (size === 128) {
    out.set(waterMask.subarray(0, 128 * 128));
    return out;
  }
  if (size > 128) {
    const scale = size / 128;
    for (let oy = 0; oy < 128; oy++) {
      const y0 = Math.floor(oy * scale);
      const y1 = Math.min(size, Math.max(y0 + 1, Math.ceil((oy + 1) * scale)));
      const dstRow = oy * 128;
      for (let ox = 0; ox < 128; ox++) {
        const x0 = Math.floor(ox * scale);
        const x1 = Math.min(size, Math.max(x0 + 1, Math.ceil((ox + 1) * scale)));
        let sum = 0;
        let count = 0;
        for (let y = y0; y < y1; y++) {
          const row = y * size;
          for (let x = x0; x < x1; x++) {
            sum += waterMask[row + x];
            count++;
          }
        }
        out[dstRow + ox] = count > 0 ? Math.round(sum / count) : 0;
      }
    }
    return out;
  }
  // Small synthetic grids (< 128): nearest sample preserves exact interior 0 / 128 / 255 class labels.
  for (let oy = 0; oy < 128; oy++) {
    const iy = Math.min(size - 1, Math.floor(((oy + 0.5) * size) / 128));
    const srcRow = iy * size;
    const dstRow = oy * 128;
    for (let ox = 0; ox < 128; ox++) {
      const ix = Math.min(size - 1, Math.floor(((ox + 0.5) * size) / 128));
      out[dstRow + ox] = waterMask[srcRow + ix];
    }
  }
  return out;
}

/**
 * Run BFS connected-component classification on a decoded `size x size` Float32 height grid (with `NaN` for NODATA).
 * - Tiny NODATA speckles (`count <= 4`): filled by neighbor average (`waterMask = 0`).
 * - Large NODATA components with `borderHeights.length === 0 || median <= 1.8 m`: Ocean/Bay (`waterMask = 255`, `h = 0`).
 * - Large NODATA components with `median > 1.8 m`: Inland lake (`waterMask = 128`, `h = p10(borderHeights)`).
 */
export function classifyDemHeights(heights: Float32Array, size = 256): DecodedDemTile {
  const n = size * size;
  const waterMask = new Uint8Array(n);
  let nanCount = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(heights[i])) nanCount++;
  }

  let hasWater = false;

  if (nanCount === n) {
    heights.fill(0);
    waterMask.fill(WATER_MASK_SEA);
    const waterMask128 = new Uint8Array(128 * 128);
    waterMask128.fill(WATER_MASK_SEA);
    return {
      heights,
      waterMask,
      waterMask128,
      size,
      hasLand: false,
      hasWater: true,
    };
  }

  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const borderStamp = new Int32Array(n);
  const borderHeights: number[] = [];
  const speckleFill = new Float32Array(4);
  let compId = 0;

  if (nanCount > 0) for (let start = 0; start < n; start++) {
    if (!Number.isNaN(heights[start]) || visited[start]) continue;
    compId++;
    let head = 0;
    let tail = 0;
    visited[start] = 1;
    queue[tail++] = start;
    borderHeights.length = 0;

    while (head < tail) {
      const idx = queue[head++];
      const y = (idx / size) | 0;
      const x = idx - y * size;

      // 4-connected neighbors
      if (x > 0) {
        const nb = idx - 1;
        if (Number.isNaN(heights[nb])) {
          if (!visited[nb]) {
            visited[nb] = 1;
            queue[tail++] = nb;
          }
        } else if (borderStamp[nb] !== compId) {
          borderStamp[nb] = compId;
          borderHeights.push(heights[nb]);
        }
      }
      if (x + 1 < size) {
        const nb = idx + 1;
        if (Number.isNaN(heights[nb])) {
          if (!visited[nb]) {
            visited[nb] = 1;
            queue[tail++] = nb;
          }
        } else if (borderStamp[nb] !== compId) {
          borderStamp[nb] = compId;
          borderHeights.push(heights[nb]);
        }
      }
      if (y > 0) {
        const nb = idx - size;
        if (Number.isNaN(heights[nb])) {
          if (!visited[nb]) {
            visited[nb] = 1;
            queue[tail++] = nb;
          }
        } else if (borderStamp[nb] !== compId) {
          borderStamp[nb] = compId;
          borderHeights.push(heights[nb]);
        }
      }
      if (y + 1 < size) {
        const nb = idx + size;
        if (Number.isNaN(heights[nb])) {
          if (!visited[nb]) {
            visited[nb] = 1;
            queue[tail++] = nb;
          }
        } else if (borderStamp[nb] !== compId) {
          borderStamp[nb] = compId;
          borderHeights.push(heights[nb]);
        }
      }
    }

    if (tail <= 4) {
      // Tiny NODATA speckle on steep slopes or structures: smooth neighbor-average land fill.
      let borderMean = 0;
      if (borderHeights.length > 0) {
        for (let i = 0; i < borderHeights.length; i++) borderMean += borderHeights[i];
        borderMean /= borderHeights.length;
      }
      for (let k = 0; k < tail; k++) {
        const idx = queue[k];
        const y = (idx / size) | 0;
        const x = idx - y * size;
        let sum = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= size) continue;
          const row = ny * size;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= size) continue;
            const nb = row + nx;
            const hv = heights[nb];
            if (!Number.isNaN(hv)) {
              // Weight cardinal 4-neighbors slightly higher than diagonals for accurate slope interpolation.
              const w = dx === 0 || dy === 0 ? 2 : 1;
              sum += hv * w;
              cnt += w;
            }
          }
        }
        speckleFill[k] = cnt > 0 ? sum / cnt : borderMean;
      }
      for (let k = 0; k < tail; k++) {
        const idx = queue[k];
        heights[idx] = speckleFill[k];
        waterMask[idx] = WATER_MASK_LAND;
      }
      continue;
    }

    hasWater = true;
    const bLen = borderHeights.length;
    if (bLen === 0) {
      for (let k = 0; k < tail; k++) {
        const idx = queue[k];
        heights[idx] = 0;
        waterMask[idx] = WATER_MASK_SEA;
      }
      continue;
    }

    borderHeights.sort((a, b) => a - b);
    const mid = bLen >> 1;
    const median = (bLen & 1) === 1 ? borderHeights[mid] : 0.5 * (borderHeights[mid - 1] + borderHeights[mid]);
    const p10Pos = 0.1 * (bLen - 1);
    const lo = Math.floor(p10Pos);
    const hi = Math.min(bLen - 1, lo + 1);
    const frac = p10Pos - lo;
    const lakeH = borderHeights[lo] * (1 - frac) + borderHeights[hi] * frac;
    // Check 3rd-lowest border pixel (immune to single-pixel LiDAR glitches, catches sea-level slipways/beaches
    // even when >90% of a port or coastal cliff tile border sits at 4-30 m seawall/cliff height).
    // Guard with lakeH <= 8.0 so elevated inland mountain lakes with a few low outflow pixels stay lakes,
    // and classify <= 3.2 m coastal/brackish lagoons as SEA so they never fall in the 1.5..3.2 m blend band.
    const lowBorderH = borderHeights[Math.min(bLen - 1, 2)];

    if (median <= 1.8 || lakeH <= 3.2 || (lowBorderH <= 1.2 && lakeH <= 8.0)) {
      for (let k = 0; k < tail; k++) {
        const idx = queue[k];
        heights[idx] = 0;
        waterMask[idx] = WATER_MASK_SEA;
      }
    } else {
      for (let k = 0; k < tail; k++) {
        const idx = queue[k];
        heights[idx] = lakeH;
        waterMask[idx] = WATER_MASK_LAKE;
      }
    }
  }

  // Detect major inland lakes recorded as exact constant water-table elevations in GSI DEM
  // (e.g. Lake Motosu 900.0 m, Lake Kawaguchi 830.5 m, Lake Ashi 724.5 m, Lake Yamanaka 980.5 m)
  // rather than NODATA. Require an elevated flat component (>= 15 m, |dh| <= 1.5 cm) enclosed
  // mostly by rising shoreline banks (>= 60% higher border neighbors) to guarantee zero false
  // positives on lowland alluvial plains, roads, or constant synthetic tiles.
  if (size >= 64) {
    const flatVisited = new Uint8Array(n);
    const minLakePixels = Math.max(32, Math.round((380 * n) / (256 * 256)));
    for (let start = 0; start < n; start++) {
      if (flatVisited[start] || waterMask[start] !== WATER_MASK_LAND) continue;
      const seedH = heights[start];
      if (!Number.isFinite(seedH) || seedH < 15.0) continue;
      compId++;
      let head = 0;
      let tail = 0;
      flatVisited[start] = 1;
      queue[tail++] = start;
      let borderTotal = 0;
      let borderHigher = 0;
      while (head < tail) {
        const idx = queue[head++];
        const y = (idx / size) | 0;
        const x = idx - y * size;
        if (x > 0) {
          const nb = idx - 1;
          const nh = heights[nb];
          if (waterMask[nb] === WATER_MASK_LAND && Math.abs(nh - seedH) <= 0.015) {
            if (!flatVisited[nb]) { flatVisited[nb] = 1; queue[tail++] = nb; }
          } else if (waterMask[nb] === WATER_MASK_LAND && Number.isFinite(nh) && borderStamp[nb] !== compId) {
            borderStamp[nb] = compId;
            borderTotal++;
            if (nh > seedH + 0.05) borderHigher++;
          }
        }
        if (x + 1 < size) {
          const nb = idx + 1;
          const nh = heights[nb];
          if (waterMask[nb] === WATER_MASK_LAND && Math.abs(nh - seedH) <= 0.015) {
            if (!flatVisited[nb]) { flatVisited[nb] = 1; queue[tail++] = nb; }
          } else if (waterMask[nb] === WATER_MASK_LAND && Number.isFinite(nh) && borderStamp[nb] !== compId) {
            borderStamp[nb] = compId;
            borderTotal++;
            if (nh > seedH + 0.05) borderHigher++;
          }
        }
        if (y > 0) {
          const nb = idx - size;
          const nh = heights[nb];
          if (waterMask[nb] === WATER_MASK_LAND && Math.abs(nh - seedH) <= 0.015) {
            if (!flatVisited[nb]) { flatVisited[nb] = 1; queue[tail++] = nb; }
          } else if (waterMask[nb] === WATER_MASK_LAND && Number.isFinite(nh) && borderStamp[nb] !== compId) {
            borderStamp[nb] = compId;
            borderTotal++;
            if (nh > seedH + 0.05) borderHigher++;
          }
        }
        if (y + 1 < size) {
          const nb = idx + size;
          const nh = heights[nb];
          if (waterMask[nb] === WATER_MASK_LAND && Math.abs(nh - seedH) <= 0.015) {
            if (!flatVisited[nb]) { flatVisited[nb] = 1; queue[tail++] = nb; }
          } else if (waterMask[nb] === WATER_MASK_LAND && Number.isFinite(nh) && borderStamp[nb] !== compId) {
            borderStamp[nb] = compId;
            borderTotal++;
            if (nh > seedH + 0.05) borderHigher++;
          }
        }
      }
      if (tail >= minLakePixels && tail < n && borderTotal > 0 && borderHigher * 5 >= borderTotal * 3) {
        hasWater = true;
        for (let k = 0; k < tail; k++) {
          waterMask[queue[k]] = WATER_MASK_LAKE;
        }
      }
    }
  }

  return {
    heights,
    waterMask,
    waterMask128: downsampleWaterMask128(waterMask, size),
    size,
    hasLand: true,
    hasWater,
  };
}

/** Decode a GSI DEM PNG RGBA buffer (`size x size x 4`) and classify ocean vs inland lakes vs land speckles. */
export function decodeAndClassifyDemTile(rgba: Uint8ClampedArray | Uint8Array, size = 256): DecodedDemTile {
  const n = size * size;
  const heights = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const off = i * 4;
    heights[i] = decodeGsiDemRgb(rgba[off], rgba[off + 1], rgba[off + 2]);
  }
  return classifyDemHeights(heights, size);
}

/** Sample a `demSize x demSize` height grid bilinearly at fractional grid coordinates `(fx, fz)`. */
function sampleDemBilinear(heights: Float32Array, demSize: number, fx: number, fz: number): number {
  if (demSize <= 1) {
    const h = heights[0];
    return Number.isFinite(h) ? h : 0;
  }
  const maxIdx = demSize - 1;
  const u = Math.max(0, Math.min(maxIdx, fx));
  const v = Math.max(0, Math.min(maxIdx, fz));
  const x0 = Math.min(maxIdx - 1, Math.floor(u));
  const z0 = Math.min(maxIdx - 1, Math.floor(v));
  const tx = u - x0;
  const tz = v - z0;
  const k = z0 * demSize + x0;
  const h00 = heights[k];
  const h10 = heights[k + 1];
  const h01 = heights[k + demSize];
  const h11 = heights[k + demSize + 1];
  const top = h00 + (h10 - h00) * tx;
  const bot = h01 + (h11 - h01) * tx;
  const h = top + (bot - top) * tz;
  return Number.isFinite(h) ? h : 0;
}

/**
 * Build tile-local DEM mesh buffers (`positions`, `normals`, `uvs`, `indices`),
 * 1-vertex downward edge skirts on all 4 borders to hide cross-LOD T-junction seams,
 * and a compact `(gridSegments + 1)^2` CPU height grid for O(1) bilinear elevation queries.
 */
export function buildDemTileMeshData(
  heights256: Float32Array,
  demSize: number,
  bounds: TileLocalBounds,
  gridSegments: number,
  sxApprox = 1,
): DemTileMeshData {
  const segs = Math.max(1, Math.round(gridSegments));
  const cols = segs + 1;
  const surfaceVerts = cols * cols;
  const totalVerts = surfaceVerts + 4 * cols;
  const surfaceQuads = segs * segs;
  const skirtQuads = 4 * segs;
  const totalIndices = 6 * (surfaceQuads + skirtQuads);

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);
  const cpuHeights = new Float32Array(surfaceVerts);

  const safeSx = Number.isFinite(sxApprox) && sxApprox > 0.1 ? sxApprox : 1;
  const skirtDepth = Math.max(12, Math.min(300, bounds.widthM * 0.015));

  let minY = Infinity;
  let maxY = -Infinity;
  const maxDem = Math.max(0, demSize - 1);
  const useMercatorZ =
    bounds.z !== undefined &&
    bounds.ty !== undefined &&
    Number.isFinite(bounds.z) &&
    Number.isFinite(bounds.ty);
  const rowWz = new Float64Array(cols);

  for (let iz = 0; iz < cols; iz++) {
    const v = iz / segs;
    const wz = useMercatorZ
      ? (ORIGIN.lat - tileYToLat(bounds.ty! + v, bounds.z!)) * M_PER_DEG_LAT
      : bounds.minZ + v * bounds.depthM;
    rowWz[iz] = wz;
    const lz = wz - bounds.cz;
    const fz = v * maxDem;
    for (let ix = 0; ix < cols; ix++) {
      const u = ix / segs;
      const wx = bounds.minX + u * bounds.widthM;
      const lx = wx - bounds.cx;
      const k = iz * cols + ix;
      const h = sampleDemBilinear(heights256, demSize, u * maxDem, fz);
      cpuHeights[k] = h;
      positions[k * 3] = lx;
      positions[k * 3 + 1] = h;
      positions[k * 3 + 2] = lz;
      uvs[k * 2] = u;
      uvs[k * 2 + 1] = v;
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;
    }
  }

  // Compute vertex normals in true physical metres using sxApprox along east-west X and exact row spacing along Z.
  const stepX = Math.max(1e-3, (bounds.widthM / segs) * safeSx);
  for (let iz = 0; iz < cols; iz++) {
    const north = iz > 0 ? iz - 1 : 0;
    const south = iz < segs ? iz + 1 : segs;
    const dzSpan = Math.max(1e-3, rowWz[south] - rowWz[north]);
    for (let ix = 0; ix < cols; ix++) {
      const west = ix > 0 ? ix - 1 : 0;
      const east = ix < segs ? ix + 1 : segs;
      const dxSpan = Math.max(1e-3, (east - west) * stepX);
      const dnx = (cpuHeights[iz * cols + west] - cpuHeights[iz * cols + east]) / dxSpan;
      const dnz = (cpuHeights[north * cols + ix] - cpuHeights[south * cols + ix]) / dzSpan;
      const invLen = 1 / Math.hypot(dnx, 1, dnz);
      const k3 = (iz * cols + ix) * 3;
      normals[k3] = dnx * invLen;
      normals[k3 + 1] = invLen;
      normals[k3 + 2] = dnz * invLen;
    }
  }

  // Main surface triangles (+Y upward CCW winding in right-handed +X east, +Y up, +Z south space).
  let offset = 0;
  for (let iz = 0; iz < segs; iz++) {
    for (let ix = 0; ix < segs; ix++) {
      const k = iz * cols + ix;
      indices[offset++] = k;
      indices[offset++] = k + cols;
      indices[offset++] = k + 1;
      indices[offset++] = k + 1;
      indices[offset++] = k + cols;
      indices[offset++] = k + cols + 1;
    }
  }

  // Helper to copy a surface border vertex downward by skirtDepth while preserving edge normal & UV.
  const writeSkirtVert = (dstIdx: number, srcIdx: number) => {
    const d3 = dstIdx * 3;
    const s3 = srcIdx * 3;
    positions[d3] = positions[s3];
    positions[d3 + 1] = positions[s3 + 1] - skirtDepth;
    positions[d3 + 2] = positions[s3 + 2];
    normals[d3] = normals[s3];
    normals[d3 + 1] = normals[s3 + 1];
    normals[d3 + 2] = normals[s3 + 2];
    const d2 = dstIdx * 2;
    const s2 = srcIdx * 2;
    uvs[d2] = uvs[s2];
    uvs[d2 + 1] = uvs[s2 + 1];
  };

  // North edge skirt (iz = 0, outward -Z)
  const northStart = surfaceVerts;
  for (let ix = 0; ix < cols; ix++) writeSkirtVert(northStart + ix, ix);
  for (let ix = 0; ix < segs; ix++) {
    const t0 = ix;
    const t1 = ix + 1;
    const b0 = northStart + ix;
    const b1 = northStart + ix + 1;
    indices[offset++] = t0;
    indices[offset++] = t1;
    indices[offset++] = b0;
    indices[offset++] = t1;
    indices[offset++] = b1;
    indices[offset++] = b0;
  }

  // South edge skirt (iz = segs, outward +Z)
  const southStart = northStart + cols;
  const southRow = segs * cols;
  for (let ix = 0; ix < cols; ix++) writeSkirtVert(southStart + ix, southRow + ix);
  for (let ix = 0; ix < segs; ix++) {
    const t0 = southRow + ix;
    const t1 = southRow + ix + 1;
    const b0 = southStart + ix;
    const b1 = southStart + ix + 1;
    indices[offset++] = t0;
    indices[offset++] = b0;
    indices[offset++] = t1;
    indices[offset++] = t1;
    indices[offset++] = b0;
    indices[offset++] = b1;
  }

  // West edge skirt (ix = 0, outward -X)
  const westStart = southStart + cols;
  for (let iz = 0; iz < cols; iz++) writeSkirtVert(westStart + iz, iz * cols);
  for (let iz = 0; iz < segs; iz++) {
    const t0 = iz * cols;
    const t1 = (iz + 1) * cols;
    const b0 = westStart + iz;
    const b1 = westStart + iz + 1;
    indices[offset++] = t0;
    indices[offset++] = b0;
    indices[offset++] = t1;
    indices[offset++] = t1;
    indices[offset++] = b0;
    indices[offset++] = b1;
  }

  // East edge skirt (ix = segs, outward +X)
  const eastStart = westStart + cols;
  for (let iz = 0; iz < cols; iz++) writeSkirtVert(eastStart + iz, iz * cols + segs);
  for (let iz = 0; iz < segs; iz++) {
    const t0 = iz * cols + segs;
    const t1 = (iz + 1) * cols + segs;
    const b0 = eastStart + iz;
    const b1 = eastStart + iz + 1;
    indices[offset++] = t0;
    indices[offset++] = t1;
    indices[offset++] = b0;
    indices[offset++] = t1;
    indices[offset++] = b1;
    indices[offset++] = b0;
  }

  if (!Number.isFinite(minY)) minY = 0;
  if (!Number.isFinite(maxY)) maxY = 0;

  return {
    positions,
    normals,
    uvs,
    indices,
    cpuHeights,
    gridSegments: segs,
    minY: minY - skirtDepth,
    maxY,
    skirtDepth,
  };
}

/** O(1), zero-allocation bilinear elevation lookup inside a resident tile's `cpuHeights`. */
export function sampleTileHeight(
  cpuHeights: Float32Array,
  gridSegments: number,
  bounds: TileLocalBounds,
  wx: number,
  wz: number,
): number {
  if (gridSegments <= 0 || bounds.widthM <= 0 || bounds.depthM <= 0) {
    return cpuHeights[0] ?? 0;
  }
  const uNorm = (wx - bounds.minX) / bounds.widthM;
  const vNorm =
    bounds.z !== undefined && bounds.ty !== undefined && Number.isFinite(bounds.z) && Number.isFinite(bounds.ty)
      ? latToTileY(ORIGIN.lat - wz / M_PER_DEG_LAT, bounds.z) - bounds.ty
      : (wz - bounds.minZ) / bounds.depthM;
  const u = (uNorm < 0 ? 0 : uNorm > 1 ? 1 : uNorm) * gridSegments;
  const v = (vNorm < 0 ? 0 : vNorm > 1 ? 1 : vNorm) * gridSegments;
  const ix0 = u >= gridSegments ? gridSegments - 1 : Math.floor(u);
  const iz0 = v >= gridSegments ? gridSegments - 1 : Math.floor(v);
  const fx = u - ix0;
  const fz = v - iz0;
  const cols = gridSegments + 1;
  const k = iz0 * cols + ix0;
  const h00 = cpuHeights[k];
  const h10 = cpuHeights[k + 1];
  const h01 = cpuHeights[k + cols];
  const h11 = cpuHeights[k + cols + 1];
  const h0 = h00 + (h10 - h00) * fx;
  const h1 = h01 + (h11 - h01) * fx;
  return h0 + (h1 - h0) * fz;
}

/**
 * Select Japan-clipped quadtree tiles across `z8` (horizon), `z10` (20–75 km),
 * `z12` (5–20 km), and `z14` (0–5 km), prioritized by distance + forward view cone,
 * capped to `maxTiles`.
 *
 * When optional `lookahead` (`focusWx`/`focusWz` or `speedMps > 35`) is supplied,
 * shifts the z14/z12 selection centers smoothly ahead of the camera (up to 2,800 m
 * for z14 and 8,000 m for z12) while always keeping the underfoot tile at highest priority.
 */
export function selectQuadtreeTiles(
  camWx: number,
  camWz: number,
  camY: number,
  fwdX: number,
  fwdZ: number,
  horizonFarM: number,
  maxTiles: number,
  lookahead?: QuadtreeLookaheadOptions,
): QuadtreeTileDescriptor[] {
  const safeMax = Math.max(0, Math.floor(maxTiles));
  if (safeMax === 0) return [];
  const safeHorizon = Math.max(10000, Number.isFinite(horizonFarM) ? horizonFarM : 95000);
  const safeCamY = Number.isFinite(camY) ? Math.max(0, camY) : 0;

  const fwdLen = Math.hypot(fwdX, fwdZ);
  const hasFwd = fwdLen > 1e-4;
  const nx = hasFwd ? fwdX / fwdLen : 0;
  const nz = hasFwd ? fwdZ / fwdLen : -1;

  let z14CenterX = camWx;
  let z14CenterZ = camWz;
  let z12CenterX = camWx;
  let z12CenterZ = camWz;

  if (lookahead) {
    const rawSpeed = lookahead.speedMps;
    const speedT =
      hasFwd && typeof rawSpeed === 'number' && Number.isFinite(rawSpeed) && rawSpeed > LOOKAHEAD_SPEED_MIN_MPS
        ? smoothstep01((rawSpeed - LOOKAHEAD_SPEED_MIN_MPS) / (LOOKAHEAD_SPEED_FULL_MPS - LOOKAHEAD_SPEED_MIN_MPS))
        : 0;
    const speedShift14 = speedT * MAX_LOOKAHEAD_Z14_M;
    const speedShift12 = speedT * MAX_LOOKAHEAD_Z12_M;

    const hasFocus =
      typeof lookahead.focusWx === 'number' &&
      Number.isFinite(lookahead.focusWx) &&
      typeof lookahead.focusWz === 'number' &&
      Number.isFinite(lookahead.focusWz);

    let focusDirX = nx;
    let focusDirZ = nz;
    let focusShift14 = 0;
    let focusShift12 = 0;

    if (hasFocus) {
      const dfx = lookahead.focusWx! - camWx;
      const dfz = lookahead.focusWz! - camWz;
      const fDist = Math.hypot(dfx, dfz);
      if (fDist > 1) {
        const fwdDot = hasFwd ? dfx * nx + dfz * nz : fDist;
        if (fwdDot > 0) {
          focusDirX = dfx / fDist;
          focusDirZ = dfz / fDist;
          const effectiveDist = hasFwd ? Math.min(fDist, fwdDot * 1.15) : fDist;
          focusShift14 = Math.min(MAX_LOOKAHEAD_Z14_M, effectiveDist);
          focusShift12 = Math.min(MAX_LOOKAHEAD_Z12_M, effectiveDist);
        }
      }
    }

    if (speedShift14 > focusShift14) {
      z14CenterX = camWx + nx * speedShift14;
      z14CenterZ = camWz + nz * speedShift14;
    } else if (focusShift14 > 0) {
      z14CenterX = camWx + focusDirX * focusShift14;
      z14CenterZ = camWz + focusDirZ * focusShift14;
    }

    if (speedShift12 > focusShift12) {
      z12CenterX = camWx + nx * speedShift12;
      z12CenterZ = camWz + nz * speedShift12;
    } else if (focusShift12 > 0) {
      z12CenterX = camWx + focusDirX * focusShift12;
      z12CenterZ = camWz + focusDirZ * focusShift12;
    }
  }

  // Altitude-aware detail gating: skip sub-pixel z14 tiles during high-altitude cruise.
  const z14Radius = safeCamY > 8500 ? 0 : safeCamY > 4500 ? 3000 : 5000;
  const rings: readonly { z: NationwideDemZoom; radiusM: number; horizonBoost: number }[] = [
    { z: 8, radiusM: safeHorizon, horizonBoost: -0.14 },
    { z: 10, radiusM: Math.min(safeHorizon, 75000), horizonBoost: -0.04 },
    { z: 12, radiusM: Math.min(safeHorizon, 20000), horizonBoost: 0 },
    { z: 14, radiusM: Math.min(safeHorizon, z14Radius), horizonBoost: 0.02 },
  ];

  const candidates: QuadtreeTileDescriptor[] = [];

  for (let r = 0; r < rings.length; r++) {
    const { z, radiusM, horizonBoost } = rings[r];
    if (radiusM <= 0) continue;

    const selCx = z === 14 ? z14CenterX : z === 12 ? z12CenterX : camWx;
    const selCz = z === 14 ? z14CenterZ : z === 12 ? z12CenterZ : camWz;

    // Project search AABB (always including underfoot camera position) to geographic bounds and clip against Japan.
    const minSearchX = Math.min(selCx - radiusM, camWx - 100);
    const maxSearchX = Math.max(selCx + radiusM, camWx + 100);
    const minSearchZ = Math.min(selCz - radiusM, camWz - 100);
    const maxSearchZ = Math.max(selCz + radiusM, camWz + 100);
    const nwGeo = fromLocal(minSearchX, minSearchZ);
    const seGeo = fromLocal(maxSearchX, maxSearchZ);
    const northLat = nwGeo.lat;
    const westLon = nwGeo.lon;
    const southLat = seGeo.lat;
    const eastLon = seGeo.lon;

    if (
      northLat < JAPAN_BOUNDS.minLat ||
      southLat > JAPAN_BOUNDS.maxLat ||
      eastLon < JAPAN_BOUNDS.minLon ||
      westLon > JAPAN_BOUNDS.maxLon
    ) {
      continue;
    }

    const cNorth = Math.min(northLat, JAPAN_BOUNDS.maxLat);
    const cSouth = Math.max(southLat, JAPAN_BOUNDS.minLat);
    const cWest = Math.max(westLon, JAPAN_BOUNDS.minLon);
    const cEast = Math.min(eastLon, JAPAN_BOUNDS.maxLon);

    const nwTile = latLonToTile(cNorth, cWest, z);
    const seTile = latLonToTile(cSouth, cEast, z);

    for (let ty = nwTile.y; ty <= seTile.y; ty++) {
      for (let tx = nwTile.x; tx <= seTile.x; tx++) {
        if (!isTileInJapan(z, tx, ty)) continue;
        const bounds = tileToLocalBounds(z, tx, ty);
        const camDx = Math.max(bounds.minX - camWx, 0, camWx - bounds.maxX);
        const camDz = Math.max(bounds.minZ - camWz, 0, camWz - bounds.maxZ);
        const distM = Math.hypot(camDx, camDz);

        const selDx = Math.max(bounds.minX - selCx, 0, selCx - bounds.maxX);
        const selDz = Math.max(bounds.minZ - selCz, 0, selCz - bounds.maxZ);
        const selDistM = Math.hypot(selDx, selDz);
        if (selDistM > radiusM && distM > 0) continue;

        const toCx = bounds.cx - camWx;
        const toCz = bounds.cz - camWz;
        const centerDist = Math.hypot(toCx, toCz);
        let dot = 1;
        if (distM > 0 && centerDist > 1 && hasFwd) {
          dot = (toCx * nx + toCz * nz) / centerDist;
        }
        const inForwardCone = distM === 0 || !hasFwd || dot > 0.15;

        let coneFactor: number;
        if (distM === 0) {
          coneFactor = 0.0;
        } else if (dot > 0.5) {
          coneFactor = 0.55;
        } else if (inForwardCone) {
          coneFactor = 0.72;
        } else if (dot < -0.2) {
          coneFactor = 1.75;
        } else {
          coneFactor = 1.25;
        }

        // Normalized score: lower is higher priority. Under-camera tiles always load first,
        // horizon z8 skeleton stays intact, and forward-cone/lookahead tiles beat rear tiles under cap.
        const normDist = (selDistM / Math.max(1, radiusM)) * coneFactor;
        const underCamBias = distM === 0 ? -1.0 + z * 0.001 : 0;
        const score = underCamBias + normDist + horizonBoost + z * 0.0005;

        candidates.push({
          key: `${z}/${tx}/${ty}`,
          z,
          tx,
          ty,
          parentKey: z === 8 ? null : `${z - 2}/${tx >> 2}/${ty >> 2}`,
          bounds,
          distM,
          score,
          inForwardCone,
        });
      }
    }
  }

  candidates.sort((a, b) => a.score - b.score || a.distM - b.distM || a.z - b.z);
  return candidates.length > safeMax ? candidates.slice(0, safeMax) : candidates;
}
