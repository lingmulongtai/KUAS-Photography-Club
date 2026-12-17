import { toLocal } from './geo.ts';

/**
 * Dense inner Osaka Bay shoreline from Akashi/Suma clockwise around Kobe, Ashiya, Nishinomiya,
 * Amagasaki, inner Osaka Port quays, Sakai, Takaishi, Izumiotsu, Kishiwada, Kaizuka and Izumisano
 * (WGS84 lat, lon). Everything seaward (west-southwest) of this line is open bay / reclaimed port
 * water and gets tidalWeight = 1.0 immediately.
 */
const BAY_SHORE: readonly [number, number][] = [
  [34.640, 135.000], // Akashi Strait west anchor
  [34.643, 135.115], // Suma
  [34.648, 135.162], // Shin-Minatogawa / Nagata
  [34.663, 135.178], // Hyogo Canal / Wada-misaki
  [34.677, 135.186], // Kobe Port / Meriken
  [34.695, 135.216], // Ikutagawa / Nada
  [34.705, 135.263], // Sumiyoshigawa / Higashinada (behind Rokko Island)
  [34.712, 135.282], // Fukae
  [34.720, 135.300], // Ashiyagawa
  [34.723, 135.324], // Shukugawa / Nishinomiya
  [34.720, 135.344], // Nishinomiya inner harbour
  [34.702, 135.363], // Mukogawa mouth / Amagasaki
  [34.701, 135.399], // Amagasaki Lock / Kanzakigawa outer
  [34.690, 135.415], // Samondogawa / Kanzakigawa inner mouth
  [34.683, 135.418], // Yodogawa inner mouth
  [34.656, 135.432], // Tempouzan / Ajigawa inner quay
  [34.648, 135.445], // Ajigawa / Shirinashigawa inner quay
  [34.636, 135.453], // Shirinashigawa / Kizugawa inner quay
  [34.624, 135.449], // Kizugawa inner quay
  [34.607, 135.440], // Sumiyoshigawa / Hirabayashi
  [34.597, 135.452], // Yamatogawa mouth
  [34.584, 135.465], // Sakai Old Port
  [34.566, 135.445], // Ishizugawa mouth
  [34.544, 135.440], // Takaishi / Hamadera Canal
  [34.519, 135.419], // Takaishi south
  [34.502, 135.396], // Izumiotsu / Otsugawa mouth
  [34.484, 135.376], // Tadaoka / Harukigawa north
  [34.470, 135.370], // Kishiwada / Harukigawa
  [34.457, 135.357], // Tsudagawa
  [34.439, 135.337], // Kaizuka / Kogigawa
  [34.422, 135.320], // Izumisano / Sanogawa
  [34.405, 135.300], // Rinku shore
  [34.375, 135.260], // Sennan / Tarui
  [34.330, 135.160], // Misaki / Tanagawa
];

const shore = BAY_SHORE.map(([lat, lon]) => toLocal(lat, lon));

const SHORE_INNER = 1500;
const SHORE_OUTER = 7000;
const SHORE_INNER_SQ = SHORE_INNER * SHORE_INNER;
const SHORE_OUTER_SQ = SHORE_OUTER * SHORE_OUTER;
const SHORE_SPAN = SHORE_OUTER - SHORE_INNER;

const BAY_PROX_CELL = 500;
const BAY_PROX_INNER = 1500;
const BAY_PROX_OUTER = 4600;
const BAY_PROX_INNER_SQ = BAY_PROX_INNER * BAY_PROX_INNER;
const BAY_PROX_OUTER_SQ = BAY_PROX_OUTER * BAY_PROX_OUTER;
const BAY_PROX_SPAN = BAY_PROX_OUTER - BAY_PROX_INNER;
const BAY_PROX_MAX_RING = Math.ceil(BAY_PROX_OUTER / BAY_PROX_CELL);

interface ShoreSegment {
  ax: number;
  az: number;
  dx: number;
  dz: number;
  invLenSq: number;
}

const shoreSegments: ShoreSegment[] = [];
let shoreMinX = Infinity, shoreMaxX = -Infinity, shoreMinZ = Infinity, shoreMaxZ = -Infinity;
for (let i = 0; i < shore.length; i++) {
  const p = shore[i];
  if (p.x < shoreMinX) shoreMinX = p.x;
  if (p.x > shoreMaxX) shoreMaxX = p.x;
  if (p.z < shoreMinZ) shoreMinZ = p.z;
  if (p.z > shoreMaxZ) shoreMaxZ = p.z;
  if (i + 1 < shore.length) {
    const b = shore[i + 1];
    const dx = b.x - p.x;
    const dz = b.z - p.z;
    const lenSq = dx * dx + dz * dz;
    if (lenSq > 0) shoreSegments.push({ ax: p.x, az: p.z, dx, dz, invLenSq: 1 / lenSq });
  }
}

/** Closed polygon enclosing the seaward (west-southwest) side of the inner-bay shoreline. */
const bayPolygon = [
  ...shore,
  { x: -120000, z: 120000 },
  { x: -120000, z: shore[0].z },
];

let polyMaxX = -Infinity, polyMinZ = Infinity, polyMaxZ = -Infinity;
for (const p of bayPolygon) {
  if (p.x > polyMaxX) polyMaxX = p.x;
  if (p.z < polyMinZ) polyMinZ = p.z;
  if (p.z > polyMaxZ) polyMaxZ = p.z;
}

function isSeawardOfShore(x: number, z: number): boolean {
  if (x > polyMaxX || z < polyMinZ || z > polyMaxZ) return false;
  let inside = false;
  for (let i = 0, j = bayPolygon.length - 1; i < bayPolygon.length; j = i++) {
    const a = bayPolygon[i];
    const b = bayPolygon[j];
    if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Signed-side-aware tidal weight in [0, 1]:
 * - Any point seaward (west-southwest) of the inner Osaka Bay shoreline returns 1.0 immediately.
 * - Any point inland returns 1.0 within 1.5 km of the shoreline, cubic-fading to 0.0 over 1.5–7.0 km.
 */
export function tidalWeight(x: number, z: number): number {
  if (isSeawardOfShore(x, z)) return 1;
  if (
    x < shoreMinX - SHORE_OUTER ||
    x > shoreMaxX + SHORE_OUTER ||
    z < shoreMinZ - SHORE_OUTER ||
    z > shoreMaxZ + SHORE_OUTER
  ) {
    return 0;
  }
  let bestSq = Infinity;
  for (let i = 0; i < shoreSegments.length; i++) {
    const s = shoreSegments[i];
    let t = ((x - s.ax) * s.dx + (z - s.az) * s.dz) * s.invLenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const ex = x - s.ax - s.dx * t;
    const ez = z - s.az - s.dz * t;
    const d2 = ex * ex + ez * ez;
    if (d2 < bestSq) bestSq = d2;
  }
  if (bestSq <= SHORE_INNER_SQ) return 1;
  if (bestSq >= SHORE_OUTER_SQ) return 0;
  const k = (SHORE_OUTER - Math.sqrt(bestSq)) / SHORE_SPAN;
  return k * k * (3 - 2 * k);
}

const evaluatorCache = new WeakMap<object, (x: number, z: number) => number>();

function createBayProximityLookup(bayPositions?: ArrayLike<number>): (x: number, z: number) => number {
  if (!bayPositions || bayPositions.length < 3) return () => 0;

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i + 2 < bayPositions.length; i += 3) {
    const x = bayPositions[i];
    const z = bayPositions[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return () => 0;

  const minGx = Math.floor(minX / BAY_PROX_CELL) - BAY_PROX_MAX_RING;
  const maxGx = Math.floor(maxX / BAY_PROX_CELL) + BAY_PROX_MAX_RING;
  const minGz = Math.floor(minZ / BAY_PROX_CELL) - BAY_PROX_MAX_RING;
  const maxGz = Math.floor(maxZ / BAY_PROX_CELL) + BAY_PROX_MAX_RING;
  const gw = maxGx - minGx + 1;
  const gh = maxGz - minGz + 1;

  // Dense 500 m spatial hash grid with BFS Chebyshev distance transform for Osaka Bay bounds.
  if (gw * gh <= 262144) {
    const cells: (number[] | undefined)[] = new Array(gw * gh);
    const ringDist = new Uint8Array(gw * gh);
    ringDist.fill(255);
    const queue = new Int32Array(gw * gh);
    let qHead = 0;
    let qTail = 0;
    const seen = new Set<string>();
    for (let i = 0; i + 2 < bayPositions.length; i += 3) {
      const x = bayPositions[i];
      const z = bayPositions[i + 2];
      const vKey = `${x},${z}`;
      if (seen.has(vKey)) continue;
      seen.add(vKey);
      const gx = Math.floor(x / BAY_PROX_CELL);
      const gz = Math.floor(z / BAY_PROX_CELL);
      const idx = (gz - minGz) * gw + (gx - minGx);
      let arr = cells[idx];
      if (!arr) {
        arr = [];
        cells[idx] = arr;
        ringDist[idx] = 0;
        queue[qTail++] = idx;
      }
      arr.push(x, z);
    }
    while (qHead < qTail) {
      const idx = queue[qHead++];
      const d = ringDist[idx];
      if (d >= BAY_PROX_MAX_RING) continue;
      const nd = d + 1;
      const cz = (idx / gw) | 0;
      const cx = idx - cz * gw;
      for (let dz = -1; dz <= 1; dz++) {
        const nz = cz + dz;
        if (nz < 0 || nz >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= gw) continue;
          const nidx = nz * gw + nx;
          if (ringDist[nidx] > nd) {
            ringDist[nidx] = nd;
            queue[qTail++] = nidx;
          }
        }
      }
    }

    return (x: number, z: number): number => {
      const gx = Math.floor(x / BAY_PROX_CELL);
      const gz = Math.floor(z / BAY_PROX_CELL);
      if (gx < minGx || gx > maxGx || gz < minGz || gz > maxGz) return 0;
      const startR = ringDist[(gz - minGz) * gw + (gx - minGx)];
      if (startR > BAY_PROX_MAX_RING) return 0;
      let bestSq = BAY_PROX_OUTER_SQ;
      for (let r = startR; r <= BAY_PROX_MAX_RING; r++) {
        if (r >= 2) {
          const lb = (r - 1) * BAY_PROX_CELL;
          if (lb * lb >= bestSq) break;
        }
        const z0 = gz - r;
        const z1 = gz + r;
        const x0 = gx - r;
        const x1 = gx + r;
        const czMin = z0 > minGz ? z0 : minGz;
        const czMax = z1 < maxGz ? z1 : maxGz;
        const cxMin = x0 > minGx ? x0 : minGx;
        const cxMax = x1 < maxGx ? x1 : maxGx;
        for (let cz = czMin; cz <= czMax; cz++) {
          const row = (cz - minGz) * gw;
          const isEdgeZ = cz === z0 || cz === z1;
          for (let cx = cxMin; cx <= cxMax; cx++) {
            if (!isEdgeZ && cx !== x0 && cx !== x1) continue;
            const arr = cells[row + (cx - minGx)];
            if (!arr) continue;
            const cellMinX = cx * BAY_PROX_CELL;
            const cellMinZ = cz * BAY_PROX_CELL;
            const cdx = x < cellMinX ? cellMinX - x : x > cellMinX + BAY_PROX_CELL ? x - (cellMinX + BAY_PROX_CELL) : 0;
            const cdz = z < cellMinZ ? cellMinZ - z : z > cellMinZ + BAY_PROX_CELL ? z - (cellMinZ + BAY_PROX_CELL) : 0;
            if (cdx * cdx + cdz * cdz >= bestSq) continue;
            for (let k = 0; k < arr.length; k += 2) {
              const dx = x - arr[k];
              const dz = z - arr[k + 1];
              const d2 = dx * dx + dz * dz;
              if (d2 < bestSq) {
                bestSq = d2;
                if (bestSq <= BAY_PROX_INNER_SQ) return 1;
              }
            }
          }
        }
      }
      if (bestSq >= BAY_PROX_OUTER_SQ) return 0;
      const k = (BAY_PROX_OUTER - Math.sqrt(bestSq)) / BAY_PROX_SPAN;
      return k * k * (3 - 2 * k);
    };
  }

  // Sparse hash-grid fallback for widely scattered synthetic test coordinates.
  const sparse = new Map<string, number[]>();
  const seen = new Set<string>();
  for (let i = 0; i + 2 < bayPositions.length; i += 3) {
    const x = bayPositions[i];
    const z = bayPositions[i + 2];
    const vKey = `${x},${z}`;
    if (seen.has(vKey)) continue;
    seen.add(vKey);
    const key = `${Math.floor(x / BAY_PROX_CELL)},${Math.floor(z / BAY_PROX_CELL)}`;
    let arr = sparse.get(key);
    if (!arr) {
      arr = [];
      sparse.set(key, arr);
    }
    arr.push(x, z);
  }
  return (x: number, z: number): number => {
    const gx = Math.floor(x / BAY_PROX_CELL);
    const gz = Math.floor(z / BAY_PROX_CELL);
    let bestSq = BAY_PROX_OUTER_SQ;
    for (let r = 0; r <= BAY_PROX_MAX_RING; r++) {
      if (r >= 2) {
        const lb = (r - 1) * BAY_PROX_CELL;
        if (lb * lb >= bestSq) break;
      }
      const z0 = gz - r;
      const z1 = gz + r;
      const x0 = gx - r;
      const x1 = gx + r;
      for (let cz = z0; cz <= z1; cz++) {
        const isEdgeZ = cz === z0 || cz === z1;
        for (let cx = x0; cx <= x1; cx++) {
          if (!isEdgeZ && cx !== x0 && cx !== x1) continue;
          const arr = sparse.get(`${cx},${cz}`);
          if (!arr) continue;
          for (let k = 0; k < arr.length; k += 2) {
            const dx = x - arr[k];
            const dz = z - arr[k + 1];
            const d2 = dx * dx + dz * dz;
            if (d2 < bestSq) {
              bestSq = d2;
              if (bestSq <= BAY_PROX_INNER_SQ) return 1;
            }
          }
        }
      }
    }
    if (bestSq >= BAY_PROX_OUTER_SQ) return 0;
    const k = (BAY_PROX_OUTER - Math.sqrt(bestSq)) / BAY_PROX_SPAN;
    return k * k * (3 - 2 * k);
  };
}

/**
 * Returns a fast evaluator computing Math.max(tidalWeight(x, z), bayProximityWeight(x, z))
 * over Part 0 bay vertex positions (stride 3: x, y, z). Cached per bayPositions buffer.
 */
export function createRiverTidalEvaluator(bayPositions?: ArrayLike<number>): (x: number, z: number) => number {
  if (!bayPositions || bayPositions.length < 3) return tidalWeight;
  if (typeof bayPositions === 'object') {
    const cached = evaluatorCache.get(bayPositions);
    if (cached) return cached;
  }
  const bayProximity = createBayProximityLookup(bayPositions);
  const evaluator = (x: number, z: number): number => {
    const tw = tidalWeight(x, z);
    if (tw >= 1) return 1;
    const bp = bayProximity(x, z);
    return bp > tw ? bp : tw;
  };
  if (typeof bayPositions === 'object') evaluatorCache.set(bayPositions, evaluator);
  return evaluator;
}

/**
 * Compute per-vertex tidal weights for Part 1 river vertices (stride 3: x, y, z)
 * combining shoreline tidalWeight(x, z) with 500 m spatial-hash proximity to Part 0 bay vertices
 * (1.0 within 1.5 km, smoothstep fading over 1.5–4.6 km) so every river vertex touching any bay
 * polygon is guaranteed aTidal === 1.0.
 */
export function computeRiverTidalWeights(
  positions: ArrayLike<number>,
  bayPositions?: ArrayLike<number>,
): Float32Array {
  const count = Math.floor(positions.length / 3);
  const out = new Float32Array(count);
  const evaluate = createRiverTidalEvaluator(bayPositions);
  for (let i = 0; i < count; i++) {
    out[i] = evaluate(positions[i * 3], positions[i * 3 + 2]);
  }
  return out;
}
