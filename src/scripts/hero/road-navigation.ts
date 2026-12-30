import { LINE, type LineFeature } from './lines-data.ts';
import { trafficLaneFraction, trafficSegments } from './traffic-access.ts';
import { chooseConnection, trafficJunctions, type Connection } from './traffic-junctions.ts';
import { signalApproaches, signalAspect, type Approach } from './traffic-signals.ts';

/** Road widths in metres for each GSI width rank (matches roads.ts / voxel-vehicles.ts 1:1). */
export const NAV_ROAD_WIDTH = [3, 4.5, 9, 16, 24] as const;

/** Left-hand Japanese driving lane offsets as fractions of road width (matches voxel-vehicles.ts CAR_LANES). */
export const NAV_CAR_LANES = [[], [], [0.25], [0.12, 0.33], [0.1, 0.24, 0.38]] as const;

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

export interface JunctionBezierTurn {
  p0x: number;
  p0z: number;
  p1x: number;
  p1z: number;
  p2x: number;
  p2z: number;
  lengthM: number;
  /** Signed turn direction: -1 = left turn, +1 = right turn, 0 = straight/gentle bend. */
  turnSign: -1 | 0 | 1;
}

export interface BezierEvalOut {
  x: number;
  z: number;
  ux: number;
  uz: number;
}

/**
 * Compute a smooth quadratic Bezier arc `(P0, P1, P2)` connecting an incoming lane exit
 * `(p0x, p0z)` heading `(inDx, inDz)` to an outgoing lane entry `(p2x, p2z)` heading `(outDx, outDz)`.
 * Validates both incoming (`s > 0`) and outgoing (`u > 0`) tangent-ray intersections so turns never
 * snap backwards, form 180° cusps, or propagate NaN. Optionally writes into `out` for zero-GC hot paths.
 */
export function computeJunctionTurnBezier(
  p0x: number,
  p0z: number,
  inDxRaw: number,
  inDzRaw: number,
  p2x: number,
  p2z: number,
  outDxRaw: number,
  outDzRaw: number,
  out?: JunctionBezierTurn,
): JunctionBezierTurn {
  const target: JunctionBezierTurn = out ?? {
    p0x: 0,
    p0z: 0,
    p1x: 0,
    p1z: 0,
    p2x: 0,
    p2z: 0,
    lengthM: 1,
    turnSign: 0,
  };

  if (
    !Number.isFinite(p0x) ||
    !Number.isFinite(p0z) ||
    !Number.isFinite(inDxRaw) ||
    !Number.isFinite(inDzRaw) ||
    !Number.isFinite(p2x) ||
    !Number.isFinite(p2z) ||
    !Number.isFinite(outDxRaw) ||
    !Number.isFinite(outDzRaw)
  ) {
    target.p0x = Number.isFinite(p0x) ? p0x : 0;
    target.p0z = Number.isFinite(p0z) ? p0z : 0;
    target.p2x = Number.isFinite(p2x) ? p2x : target.p0x;
    target.p2z = Number.isFinite(p2z) ? p2z : target.p0z - 1;
    target.p1x = (target.p0x + target.p2x) * 0.5;
    target.p1z = (target.p0z + target.p2z) * 0.5;
    target.lengthM = Math.max(1.0, Math.hypot(target.p2x - target.p0x, target.p2z - target.p0z));
    target.turnSign = 0;
    return target;
  }

  const inLen = Math.hypot(inDxRaw, inDzRaw);
  const outLen = Math.hypot(outDxRaw, outDzRaw);
  const inDx = inLen > 1e-6 ? inDxRaw / inLen : 0;
  const inDz = inLen > 1e-6 ? inDzRaw / inLen : -1;
  const outDx = outLen > 1e-6 ? outDxRaw / outLen : inDx;
  const outDz = outLen > 1e-6 ? outDzRaw / outLen : inDz;

  const chordX = p2x - p0x;
  const chordZ = p2z - p0z;
  const chordLen = Math.hypot(chordX, chordZ);

  // 2D cross product in XZ: positive = turning right in Y-up compass frame (N=(0,-1) -> E=(1,0) => +1).
  const cross = inDx * outDz - inDz * outDx;
  const dot = inDx * outDx + inDz * outDz;
  const turnSign: -1 | 0 | 1 = cross > 0.22 ? 1 : cross < -0.22 ? -1 : 0;

  if (chordLen < 0.25) {
    target.p0x = p0x;
    target.p0z = p0z;
    target.p1x = (p0x + p2x) * 0.5;
    target.p1z = (p0z + p2z) * 0.5;
    target.p2x = p2x;
    target.p2z = p2z;
    target.lengthM = Math.max(0.5, chordLen);
    target.turnSign = turnSign;
    return target;
  }

  const midX = (p0x + p2x) * 0.5;
  const midZ = (p0z + p2z) * 0.5;
  const minRay = chordLen * 0.14;
  const maxRay = chordLen * 0.96;

  let p1x = midX;
  let p1z = midZ;

  if (Math.abs(cross) > 0.14) {
    // Solve s * inD + u * outD = P2 - P0  =>  P1 = P0 + s*inD = P2 - u*outD
    const s = (chordX * outDz - chordZ * outDx) / cross;
    const u = (inDx * chordZ - inDz * chordX) / cross;
    if (Number.isFinite(s) && Number.isFinite(u) && s >= minRay && s <= maxRay && u >= minRay && u <= maxRay) {
      p1x = p0x + inDx * s;
      p1z = p0z + inDz * s;
    } else {
      // Staggered or tight offset corner: bias P1 along the chord + outward turn normal so both
      // entry and exit tangents stay strictly forward without reversed exit snap or cusps.
      const bisX = inDx - outDx;
      const bisZ = inDz - outDz;
      const bisLen = Math.hypot(bisX, bisZ);
      if (bisLen > 1e-4) {
        const push = Math.min(chordLen * 0.42, Math.max(minRay, chordLen * 0.32));
        p1x = midX + (bisX / bisLen) * push;
        p1z = midZ + (bisZ / bisLen) * push;
      } else {
        const clampedS = Math.max(minRay, Math.min(maxRay, Number.isFinite(s) ? s : chordLen * 0.42));
        const clampedU = Math.max(minRay, Math.min(maxRay, Number.isFinite(u) ? u : chordLen * 0.42));
        const ax = p0x + inDx * clampedS;
        const az = p0z + inDz * clampedS;
        const bx = p2x - outDx * clampedU;
        const bz = p2z - outDz * clampedU;
        p1x = (ax + bx + midX) / 3;
        p1z = (az + bz + midZ) / 3;
      }
    }
  } else if (dot < -0.5) {
    // 180° U-turn reversal: bow control point strictly forward along `inD` and offset laterally
    // off the chord so velocity never drops to zero (eliminates 180° reversal cusps).
    const bow = Math.max(2.6, chordLen * 0.55);
    const chordUx = chordX / chordLen;
    const chordUz = chordZ / chordLen;
    const alignIn = Math.abs(inDx * chordUx + inDz * chordUz);
    if (alignIn > 0.85) {
      // Anti-parallel along same axis: deflect laterally to left-hand arc side
      const latX = inDz;
      const latZ = -inDx;
      p1x = midX + latX * bow;
      p1z = midZ + latZ * bow;
    } else {
      p1x = midX + inDx * bow;
      p1z = midZ + inDz * bow;
    }
  } else {
    // Gentle lane-shift bend: average incoming & reverse-outgoing half-chords for smooth S-free shift
    const half = chordLen * 0.45;
    p1x = 0.5 * (p0x + inDx * half + (p2x - outDx * half));
    p1z = 0.5 * (p0z + inDz * half + (p2z - outDz * half));
  }

  // Approximate true arc length with an 8-segment polyline sum (accurate to < 0.2% for 90°/180° turns).
  let lengthM = 0;
  let prevX = p0x;
  let prevZ = p0z;
  const STEPS = 8;
  for (let k = 1; k <= STEPS; k++) {
    const t = k / STEPS;
    const omt = 1 - t;
    const x = omt * omt * p0x + 2 * omt * t * p1x + t * t * p2x;
    const z = omt * omt * p0z + 2 * omt * t * p1z + t * t * p2z;
    lengthM += Math.hypot(x - prevX, z - prevZ);
    prevX = x;
    prevZ = z;
  }

  target.p0x = p0x;
  target.p0z = p0z;
  target.p1x = p1x;
  target.p1z = p1z;
  target.p2x = p2x;
  target.p2z = p2z;
  target.lengthM = Math.max(1.0, lengthM);
  target.turnSign = dot < -0.5 ? 1 : turnSign;
  return target;
}

/** Zero-GC quadratic Bezier position & normalized tangent evaluation at `t in [0, 1]`. */
export function evalQuadraticBezier(
  p0x: number,
  p0z: number,
  p1x: number,
  p1z: number,
  p2x: number,
  p2z: number,
  tRaw: number,
  out: BezierEvalOut,
): BezierEvalOut {
  const t = tRaw < 0 ? 0 : tRaw > 1 ? 1 : tRaw;
  const omt = 1 - t;
  out.x = omt * omt * p0x + 2 * omt * t * p1x + t * t * p2x;
  out.z = omt * omt * p0z + 2 * omt * t * p1z + t * t * p2z;

  const tx = 2 * omt * (p1x - p0x) + 2 * t * (p2x - p1x);
  const tz = 2 * omt * (p1z - p0z) + 2 * t * (p2z - p1z);
  const tLen = Math.hypot(tx, tz);
  if (tLen > 1e-5) {
    out.ux = tx / tLen;
    out.uz = tz / tLen;
  } else {
    const cx = p2x - p0x;
    const cz = p2z - p0z;
    const cLen = Math.hypot(cx, cz);
    out.ux = cLen > 1e-5 ? cx / cLen : 0;
    out.uz = cLen > 1e-5 ? cz / cLen : -1;
  }
  return out;
}

/* ---------- Player Lane-Following Kyoto Road Network & Signal-Obeying Auto-Drive ---------- */

export interface AutopilotPath {
  readonly pts: Float32Array;
  readonly cum: Float32Array;
  readonly rank: number;
  readonly motorway: boolean;
}

export interface RoadAutopilotNetwork {
  readonly paths: readonly AutopilotPath[];
  readonly junctions: readonly Connection[][][];
  readonly approaches: readonly Approach[];
  /** Approach index per `path * 2 + end` (`-1` if uncontrolled). */
  readonly controlled: Int32Array;
  readonly cellSize: number;
  readonly grid: ReadonlyMap<string, readonly number[]>;
}

export interface AutopilotCursor {
  pathIdx: number;
  segIdx: number;
  distM: number;
  dir: 1 | -1;
  laneOffsetM: number;
  speedMps: number;
  /** Pre-selected outgoing connection at the upcoming junction so RNG is not re-rolled during approach. */
  pendingConnKey: number;
  pendingConn: Connection | null;
  /** Active smooth Bezier turn across an intersection, or `null` when cruising a road segment. */
  turn: (JunctionBezierTurn & {
    distM: number;
    nextPathIdx: number;
    nextDir: 1 | -1;
    nextDistM: number;
    nextLaneOffsetM: number;
  }) | null;
  rngState: number;
}

export interface AutopilotStepResult {
  x: number;
  z: number;
  yawDeg: number;
  speedMps: number;
  steerAngleRad: number;
  braking: boolean;
  turnSignal: -1 | 0 | 1;
  atRedLight: boolean;
  turning: boolean;
}

const CELL_SIZE = 120;
const AUTO_SPEED_CAR_RANK = [0, 7.2, 8.8, 10.6, 12.2] as const;  // ~26..44 km/h Japanese city speeds
const AUTO_SPEED_BIKE_RANK = [0, 5.2, 6.2, 7.2, 8.0] as const;   // ~19..29 km/h urban street bike speeds

function nextRand(cursor: AutopilotCursor): number {
  let x = cursor.rngState | 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  cursor.rngState = x || 123456789;
  return ((cursor.rngState >>> 0) % 1_000_000) / 1_000_000;
}

/**
 * Build a compact, spatially indexed Japanese left-hand driving road network with live traffic
 * signals for player Auto-Drive (matches `voxel-vehicles.ts` road widths, 80 m segment threshold,
 * `trafficJunctions`, and `signalApproaches` 1:1 so stop bars & green/red phases stay perfectly synced).
 */
export function buildRoadAutopilotNetwork(
  lines: readonly LineFeature[],
  groundAt?: (x: number, z: number) => number,
  roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
  signalLimit = 420,
): RoadAutopilotNetwork {
  const paths: AutopilotPath[] = [];
  for (const f of lines) {
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 2) continue;
    for (const p of trafficSegments(f.pts)) {
      const n = p.length / 2;
      if (n < 2) continue;
      const cum = new Float32Array(n);
      for (let i = 1; i < n; i++) {
        cum[i] = cum[i - 1] + Math.hypot(p[i * 2] - p[i * 2 - 2], p[i * 2 + 1] - p[i * 2 - 1]);
      }
      if (cum[n - 1] < 80) continue;
      paths.push({ pts: p, cum, rank, motorway: (f.attr >> 4) === 3 });
    }
  }

  const junctions = trafficJunctions(paths);
  const elevated = (x: number, z: number, dx: number, dz: number) => {
    if (!roadHeight || !groundAt) return false;
    return roadHeight(x, z, dx, dz) > groundAt(x, z) + 1;
  };
  const approaches = signalApproaches(paths, junctions, NAV_ROAD_WIDTH, elevated, signalLimit);
  const controlled = new Int32Array(paths.length * 2).fill(-1);
  for (let i = 0; i < approaches.length; i++) {
    const arm = approaches[i];
    controlled[arm.path * 2 + arm.end] = i;
  }

  const grid = new Map<string, number[]>();
  const addToCell = (cx: number, cz: number, idx: number) => {
    const key = `${cx},${cz}`;
    let list = grid.get(key);
    if (!list) {
      list = [];
      grid.set(key, list);
    }
    if (list[list.length - 1] !== idx) list.push(idx);
  };
  for (let pi = 0; pi < paths.length; pi++) {
    const pts = paths[pi].pts;
    for (let i = 0; i < pts.length - 2; i += 2) {
      const minX = Math.floor(Math.min(pts[i], pts[i + 2]) / CELL_SIZE);
      const maxX = Math.floor(Math.max(pts[i], pts[i + 2]) / CELL_SIZE);
      const minZ = Math.floor(Math.min(pts[i + 1], pts[i + 3]) / CELL_SIZE);
      const maxZ = Math.floor(Math.max(pts[i + 1], pts[i + 3]) / CELL_SIZE);
      for (let gx = minX; gx <= maxX; gx++) {
        for (let gz = minZ; gz <= maxZ; gz++) addToCell(gx, gz, pi);
      }
    }
  }

  return { paths, junctions, approaches, controlled, cellSize: CELL_SIZE, grid };
}

export function laneOffsetForRank(rank: number, isBike: boolean): number {
  const r = Math.min(4, Math.max(2, rank));
  const w = NAV_ROAD_WIDTH[r];
  const lanes = NAV_CAR_LANES[r];
  const baseFrac = lanes.length > 0 ? lanes[lanes.length - 1] : 0.25;
  // Bikes hug closer to the left curb edge in Japanese traffic.
  return (isBike ? Math.min(0.44, baseFrac + 0.06) : baseFrac) * w;
}

interface PoseScratch {
  x: number;
  z: number;
  ux: number;
  uz: number;
}

function samplePathPoseInto(
  path: AutopilotPath,
  segIdx: number,
  distM: number,
  dir: 1 | -1,
  laneOffsetM: number,
  out: PoseScratch,
): PoseScratch {
  const p = path.pts;
  const maxSeg = path.cum.length - 2;
  const s = Math.max(0, Math.min(maxSeg, segIdx));
  const ax = p[s * 2];
  const az = p[s * 2 + 1];
  const bx = p[s * 2 + 2];
  const bz = p[s * 2 + 3];
  const segLen = Math.max(1e-4, path.cum[s + 1] - path.cum[s]);
  const t = Math.max(0, Math.min(1, (distM - path.cum[s]) / segLen));
  const ux = ((bx - ax) / segLen) * dir;
  const uz = ((bz - az) / segLen) * dir;
  const cx = ax + (bx - ax) * t;
  const cz = az + (bz - az) * t;
  const frac = trafficLaneFraction(cx, cz, uz * laneOffsetM, -ux * laneOffsetM);
  out.x = cx + uz * laneOffsetM * frac;
  out.z = cz - ux * laneOffsetM * frac;
  out.ux = ux;
  out.uz = uz;
  return out;
}

/**
 * Snap a player's vehicle at `(wx, wz, yawDeg)` onto the nearest Kyoto road segment and true
 * Japanese left-hand lane, excluding express motorways when riding a Street-Bike.
 */
export function snapToNearestLane(
  net: RoadAutopilotNetwork | null | undefined,
  wx: number,
  wz: number,
  yawDeg: number,
  initialSpeedMps = 0,
  isBike = false,
  maxSearchRadiusM = 95,
): AutopilotCursor | null {
  if (!net || net.paths.length === 0) return null;
  if (!Number.isFinite(wx) || !Number.isFinite(wz)) return null;

  const gx = Math.floor(wx / net.cellSize);
  const gz = Math.floor(wz / net.cellSize);
  const fwdX = Math.sin(yawDeg * DEG_TO_RAD);
  const fwdZ = -Math.cos(yawDeg * DEG_TO_RAD);

  const visited = new Set<number>();
  let bestScore = Infinity;
  let bestPath = -1;
  let bestSeg = 0;
  let bestDistM = 0;
  let bestDir: 1 | -1 = 1;

  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const list = net.grid.get(`${gx + dx},${gz + dz}`);
      if (!list) continue;
      for (let k = 0; k < list.length; k++) {
        const pi = list[k];
        if (visited.has(pi)) continue;
        visited.add(pi);
        const path = net.paths[pi];
        if (isBike && path.motorway) continue;
        const pts = path.pts;
        for (let s = 0; s < path.cum.length - 1; s++) {
          const ax = pts[s * 2];
          const az = pts[s * 2 + 1];
          const bx = pts[s * 2 + 2];
          const bz = pts[s * 2 + 3];
          const vx = bx - ax;
          const vz = bz - az;
          const lenSq = vx * vx + vz * vz;
          if (lenSq < 1e-4) continue;
          const t = Math.max(0, Math.min(1, ((wx - ax) * vx + (wz - az) * vz) / lenSq));
          const px = ax + vx * t;
          const pz = az + vz * t;
          const d = Math.hypot(wx - px, wz - pz);
          if (d > maxSearchRadiusM) continue;
          const invL = 1 / Math.sqrt(lenSq);
          const ux = vx * invL;
          const uz = vz * invL;
          const dot = ux * fwdX + uz * fwdZ;
          const candidateDir: 1 | -1 = dot >= 0 ? 1 : -1;
          const alignBonus = (1 - Math.abs(dot)) * 12;
          const rankBonus = (4 - Math.min(4, path.rank)) * 2.5;
          const motorwayPenalty = path.motorway ? 18 : 0;
          const score = d + alignBonus + rankBonus + motorwayPenalty;
          if (score < bestScore) {
            bestScore = score;
            bestPath = pi;
            bestSeg = s;
            bestDistM = path.cum[s] + t * Math.sqrt(lenSq);
            bestDir = candidateDir;
          }
        }
      }
    }
  }

  if (bestPath < 0) return null;
  const path = net.paths[bestPath];
  const seed = Math.abs(Math.round(wx * 31 + wz * 17 + bestPath * 131)) || 424242;
  return {
    pathIdx: bestPath,
    segIdx: bestSeg,
    distM: bestDistM,
    dir: bestDir,
    laneOffsetM: laneOffsetForRank(path.rank, isBike),
    speedMps: Math.max(0, initialSpeedMps),
    pendingConnKey: -1,
    pendingConn: null,
    turn: null,
    rngState: seed,
  };
}

const _bezScratch: BezierEvalOut = { x: 0, z: 0, ux: 0, uz: -1 };
const _poseScratch: PoseScratch = { x: 0, z: 0, ux: 0, uz: -1 };
const _aheadScratch: PoseScratch = { x: 0, z: 0, ux: 0, uz: -1 };
const _outPoseScratch: PoseScratch = { x: 0, z: 0, ux: 0, uz: -1 };
const _turnScratch: JunctionBezierTurn = { p0x: 0, p0z: 0, p1x: 0, p1z: 0, p2x: 0, p2z: 0, lengthM: 1, turnSign: 0 };
const _filteredConns: Connection[] = [];

function pickConnectionForVehicle(
  net: RoadAutopilotNetwork,
  conns: readonly Connection[],
  inDx: number,
  inDz: number,
  rand: number,
  isBike: boolean,
): Connection | null {
  if (!conns.length) return null;
  if (!isBike) return chooseConnection(conns, inDx, inDz, rand);
  _filteredConns.length = 0;
  for (let i = 0; i < conns.length; i++) {
    if (!net.paths[conns[i].path].motorway) _filteredConns.push(conns[i]);
  }
  return _filteredConns.length ? chooseConnection(_filteredConns, inDx, inDz, rand) : null;
}

function writeStep(
  out: AutopilotStepResult,
  x: number,
  z: number,
  yawDeg: number,
  speedMps: number,
  steerAngleRad: number,
  braking: boolean,
  turnSignal: -1 | 0 | 1,
  atRedLight: boolean,
  turning: boolean,
): AutopilotStepResult {
  out.x = x;
  out.z = z;
  out.yawDeg = yawDeg;
  out.speedMps = speedMps;
  out.steerAngleRad = steerAngleRad;
  out.braking = braking;
  out.turnSignal = turnSignal;
  out.atRedLight = atRedLight;
  out.turning = turning;
  return out;
}

/**
 * Advance a player's lane-following Auto-Drive cursor along Kyoto's roads:
 * obeys traffic lights (1:1 synced stop bar), decelerates cleanly before white stop bars
 * and dead ends, and carves tangent-matched quadratic Bezier fillets starting BEFORE the
 * intersection center so Japanese left-hand left & right turns stay strictly inside the curb.
 */
export function stepRoadAutopilot(
  net: RoadAutopilotNetwork,
  cursor: AutopilotCursor,
  dtRaw: number,
  timeSec: number,
  speedMult = 1.0,
  isBike = false,
  out?: AutopilotStepResult,
): AutopilotStepResult {
  const result: AutopilotStepResult = out ?? {
    x: 0,
    z: 0,
    yawDeg: 0,
    speedMps: 0,
    steerAngleRad: 0,
    braking: false,
    turnSignal: 0,
    atRedLight: false,
    turning: false,
  };

  const dt = Math.max(0.001, Math.min(0.08, Number.isFinite(dtRaw) ? dtRaw : 0.016));
  const mult = Math.max(0.5, Math.min(2.2, Number.isFinite(speedMult) ? speedMult : 1.0));
  let path = net.paths[cursor.pathIdx];
  const rankIdx = Math.min(4, Math.max(2, path.rank));
  const cruiseBase = (isBike ? AUTO_SPEED_BIKE_RANK[rankIdx] : AUTO_SPEED_CAR_RANK[rankIdx]) * (0.65 + mult * 0.35);

  let atRedLight = false;
  let braking = false;
  let turnSignal: -1 | 0 | 1 = 0;

  // 1. If currently executing a smooth quadratic Bezier intersection turn (or dead-end U-turn)
  if (cursor.turn) {
    const turn = cursor.turn;
    const cornerSpeed = Math.max(3.6, cruiseBase * 0.62);
    if (cornerSpeed > cursor.speedMps) {
      cursor.speedMps = Math.min(cornerSpeed, cursor.speedMps + 4.5 * dt);
    } else {
      cursor.speedMps = Math.max(cornerSpeed, cursor.speedMps - 6.5 * dt);
      if (cursor.speedMps > cornerSpeed + 0.15) braking = true;
    }
    turn.distM += cursor.speedMps * dt;
    turnSignal = turn.turnSign;

    if (turn.distM >= turn.lengthM) {
      const overflow = turn.distM - turn.lengthM;
      cursor.pathIdx = turn.nextPathIdx;
      cursor.dir = turn.nextDir;
      cursor.laneOffsetM = turn.nextLaneOffsetM;
      cursor.pendingConnKey = -1;
      cursor.pendingConn = null;
      path = net.paths[cursor.pathIdx];
      const totalLen = path.cum[path.cum.length - 1];
      cursor.distM = cursor.dir > 0
        ? Math.min(totalLen, turn.nextDistM + overflow)
        : Math.max(0, turn.nextDistM - overflow);
      cursor.segIdx = 0;
      while (cursor.segIdx < path.cum.length - 2 && path.cum[cursor.segIdx + 1] < cursor.distM) cursor.segIdx++;
      cursor.turn = null;
    } else {
      const u = turn.distM / turn.lengthM;
      evalQuadraticBezier(turn.p0x, turn.p0z, turn.p1x, turn.p1z, turn.p2x, turn.p2z, u, _bezScratch);
      const yawDeg = ((Math.atan2(_bezScratch.ux, -_bezScratch.uz) * RAD_TO_DEG) % 360 + 360) % 360;
      const steerAngleRad = turn.turnSign * 0.24 * Math.sin(u * Math.PI);
      return writeStep(
        result,
        _bezScratch.x,
        _bezScratch.z,
        yawDeg,
        cursor.speedMps,
        steerAngleRad,
        braking,
        turnSignal,
        false,
        true,
      );
    }
  }

  // 2. Straight / curved road segment following with traffic-signal obedience
  const totalLen = path.cum[path.cum.length - 1];
  const end: 0 | 1 = cursor.dir > 0 ? 1 : 0;
  const remainingM = end === 1 ? totalLen - cursor.distM : cursor.distM;
  const sigIdx = net.controlled[cursor.pathIdx * 2 + end];
  const conns = net.junctions[cursor.pathIdx][end];

  let stopBarM = -1;
  let signalBlocked = false;
  let targetSpeed = cruiseBase;
  if (sigIdx >= 0) {
    const arm = net.approaches[sigIdx];
    const aspect = signalAspect(timeSec, arm.phase); // 0 = green, 1 = amber, 2 = red
    stopBarM = arm.line + 2.4; // exact match with voxel-vehicles.ts
    if (aspect !== 0 && remainingM >= stopBarM - 0.15 && remainingM < stopBarM + 42) {
      signalBlocked = true;
      const distToStop = Math.max(0, remainingM - stopBarM);
      const safeStopSpeed = distToStop < 0.35 ? 0 : Math.sqrt(6.4 * distToStop);
      if (safeStopSpeed < targetSpeed) {
        targetSpeed = safeStopSpeed;
        braking = cursor.speedMps > 0.35;
      }
      if (distToStop < 2.2 && cursor.speedMps < 0.8) {
        atRedLight = true;
      }
    }
  }

  // Approach intersection gently on green, and slow smoothly before dead ends too (M2)
  if (remainingM < 22) {
    const approachTarget = conns.length > 0 ? Math.max(5.2, cruiseBase * 0.74) : Math.max(3.2, cruiseBase * 0.45);
    targetSpeed = Math.min(targetSpeed, approachTarget);
  }

  const maxAccel = isBike ? 3.2 : 3.8;
  const maxDecel = 7.5;
  if (targetSpeed > cursor.speedMps) {
    cursor.speedMps = Math.min(targetSpeed, cursor.speedMps + maxAccel * dt);
  } else {
    const drop = Math.min(cursor.speedMps - targetSpeed, maxDecel * dt);
    cursor.speedMps = Math.max(0, cursor.speedMps - drop);
    if (drop > 0.04) braking = true;
  }

  let stepM = cursor.speedMps * dt;
  // Never roll past an active red/amber stop line
  if (signalBlocked && stopBarM >= 0 && remainingM >= stopBarM - 0.15) {
    stepM = Math.min(stepM, Math.max(0, remainingM - stopBarM));
    if (remainingM - stepM <= stopBarM + 0.45) {
      cursor.speedMps = Math.min(cursor.speedMps, 0.05);
      atRedLight = true;
      braking = true;
    }
  }

  cursor.distM += cursor.dir * stepM;
  cursor.laneOffsetM = laneOffsetForRank(path.rank, isBike);

  // 3. Turn-entry trigger BEFORE the junction center so Japanese left-hand left turns enter with s>0, u>0 (C2)
  const newRemainingM = end === 1 ? totalLen - cursor.distM : cursor.distM;
  const inLeadM = Math.min(totalLen * 0.35, Math.max(cursor.laneOffsetM + 4.0, 11.5));
  const connKey = cursor.pathIdx * 2 + end;

  // Pre-choose outgoing connection once when approaching within 28 m of the junction (shows realistic turn signal!)
  if (newRemainingM < 28 && conns.length > 0 && cursor.pendingConnKey !== connKey) {
    const pts = path.pts;
    const a = end ? pts.length - 4 : 2;
    const b = end ? pts.length - 2 : 0;
    const rawDx = pts[b] - pts[a];
    const rawDz = pts[b + 1] - pts[a + 1];
    const segL = Math.hypot(rawDx, rawDz) || 1;
    cursor.pendingConnKey = connKey;
    cursor.pendingConn = pickConnectionForVehicle(net, conns, rawDx / segL, rawDz / segL, nextRand(cursor), isBike);
  }

  const canEnterTurn = !signalBlocked && !atRedLight && (stopBarM < 0 || newRemainingM <= stopBarM + 0.25);
  const hitEnd = cursor.dir > 0 ? cursor.distM >= totalLen : cursor.distM <= 0;
  const readyForTurn = canEnterTurn && cursor.pendingConnKey === connKey && cursor.pendingConn !== null && newRemainingM <= inLeadM;

  if (readyForTurn || hitEnd) {
    const next = cursor.pendingConnKey === connKey ? cursor.pendingConn : null;
    if (next) {
      const nextPath = net.paths[next.path];
      const nextLen = nextPath.cum[nextPath.cum.length - 1];
      const nextDir: 1 | -1 = next.end ? -1 : 1;
      const nextLane = laneOffsetForRank(nextPath.rank, isBike);
      const outLeadM = Math.min(nextLen * 0.35, Math.max(nextLane + 4.0, 11.5));
      const nextDistM = next.end ? Math.max(0, nextLen - outLeadM) : Math.min(nextLen, outLeadM);
      let nextSeg = 0;
      while (nextSeg < nextPath.cum.length - 2 && nextPath.cum[nextSeg + 1] < nextDistM) nextSeg++;
      samplePathPoseInto(nextPath, nextSeg, nextDistM, nextDir, nextLane, _outPoseScratch);

      let curSeg = cursor.segIdx;
      const maxS = path.cum.length - 2;
      if (curSeg > maxS) curSeg = maxS;
      const clampedDist = Math.max(0, Math.min(totalLen, cursor.distM));
      while (curSeg < maxS && path.cum[curSeg + 1] < clampedDist) curSeg++;
      while (curSeg > 0 && path.cum[curSeg] > clampedDist) curSeg--;
      samplePathPoseInto(path, curSeg, clampedDist, cursor.dir, cursor.laneOffsetM, _poseScratch);

      const dot = _poseScratch.ux * _outPoseScratch.ux + _poseScratch.uz * _outPoseScratch.uz;
      if (dot < 0.96) {
        const bez = computeJunctionTurnBezier(
          _poseScratch.x,
          _poseScratch.z,
          _poseScratch.ux,
          _poseScratch.uz,
          _outPoseScratch.x,
          _outPoseScratch.z,
          _outPoseScratch.ux,
          _outPoseScratch.uz,
          _turnScratch,
        );
        const startDist = Math.min(bez.lengthM * 0.12, Math.max(0.05, stepM * 0.35));
        cursor.turn = {
          p0x: bez.p0x,
          p0z: bez.p0z,
          p1x: bez.p1x,
          p1z: bez.p1z,
          p2x: bez.p2x,
          p2z: bez.p2z,
          lengthM: bez.lengthM,
          turnSign: bez.turnSign,
          distM: startDist,
          nextPathIdx: next.path,
          nextDir,
          nextDistM,
          nextLaneOffsetM: nextLane,
        };
        evalQuadraticBezier(bez.p0x, bez.p0z, bez.p1x, bez.p1z, bez.p2x, bez.p2z, startDist / bez.lengthM, _bezScratch);
        const yawDeg = ((Math.atan2(_bezScratch.ux, -_bezScratch.uz) * RAD_TO_DEG) % 360 + 360) % 360;
        return writeStep(
          result,
          _bezScratch.x,
          _bezScratch.z,
          yawDeg,
          cursor.speedMps,
          bez.turnSign * 0.16,
          false,
          bez.turnSign,
          false,
          true,
        );
      }

      // Straight continuation: only switch segments once we actually reach the junction endpoint
      if (hitEnd) {
        const overflow = end ? cursor.distM - totalLen : -cursor.distM;
        cursor.pathIdx = next.path;
        cursor.dir = nextDir;
        cursor.distM = next.end ? Math.max(0, nextLen - Math.max(0.25, overflow)) : Math.min(nextLen, Math.max(0.25, overflow));
        cursor.laneOffsetM = nextLane;
        cursor.pendingConnKey = -1;
        cursor.pendingConn = null;
        path = nextPath;
      }
    } else if (hitEnd) {
      // Smooth dead-end U-turn Bezier across to opposite Japanese left-hand lane (M2)
      const clampedDist = Math.max(0.5, Math.min(totalLen - 0.5, cursor.distM));
      const maxS = path.cum.length - 2;
      const curSeg = end ? maxS : 0;
      const oppDir: 1 | -1 = cursor.dir > 0 ? -1 : 1;
      const oppDist = Math.max(0.5, Math.min(totalLen - 0.5, clampedDist + oppDir * Math.min(6, totalLen * 0.15)));
      samplePathPoseInto(path, curSeg, clampedDist, cursor.dir, cursor.laneOffsetM, _poseScratch);
      samplePathPoseInto(path, curSeg, oppDist, oppDir, cursor.laneOffsetM, _outPoseScratch);
      const bez = computeJunctionTurnBezier(
        _poseScratch.x,
        _poseScratch.z,
        _poseScratch.ux,
        _poseScratch.uz,
        _outPoseScratch.x,
        _outPoseScratch.z,
        _outPoseScratch.ux,
        _outPoseScratch.uz,
        _turnScratch,
      );
      cursor.pendingConnKey = -1;
      cursor.pendingConn = null;
      cursor.turn = {
        p0x: bez.p0x,
        p0z: bez.p0z,
        p1x: bez.p1x,
        p1z: bez.p1z,
        p2x: bez.p2x,
        p2z: bez.p2z,
        lengthM: bez.lengthM,
        turnSign: 1,
        distM: Math.min(bez.lengthM * 0.1, 0.15),
        nextPathIdx: cursor.pathIdx,
        nextDir: oppDir,
        nextDistM: oppDist,
        nextLaneOffsetM: cursor.laneOffsetM,
      };
      evalQuadraticBezier(bez.p0x, bez.p0z, bez.p1x, bez.p1z, bez.p2x, bez.p2z, cursor.turn.distM / bez.lengthM, _bezScratch);
      const yawDeg = ((Math.atan2(_bezScratch.ux, -_bezScratch.uz) * RAD_TO_DEG) % 360 + 360) % 360;
      return writeStep(
        result,
        _bezScratch.x,
        _bezScratch.z,
        yawDeg,
        cursor.speedMps,
        0.24,
        true,
        1,
        false,
        true,
      );
    }
  }

  // Show proactive turn signal while approaching an imminent turning junction
  if (cursor.pendingConnKey === connKey && cursor.pendingConn && newRemainingM < 28) {
    const nextPath = net.paths[cursor.pendingConn.path];
    const nextDir: 1 | -1 = cursor.pendingConn.end ? -1 : 1;
    const pts = path.pts;
    const a = end ? pts.length - 4 : 2;
    const b = end ? pts.length - 2 : 0;
    const inDx = pts[b] - pts[a];
    const inDz = pts[b + 1] - pts[a + 1];
    const inL = Math.hypot(inDx, inDz) || 1;
    const npts = nextPath.pts;
    const na = cursor.pendingConn.end ? npts.length - 2 : 0;
    const nb = cursor.pendingConn.end ? npts.length - 4 : 2;
    const outDx = (npts[nb] - npts[na]) * (nextDir > 0 ? 1 : -1) * (cursor.pendingConn.end ? -1 : 1);
    const outDz = (npts[nb + 1] - npts[na + 1]) * (nextDir > 0 ? 1 : -1) * (cursor.pendingConn.end ? -1 : 1);
    const outL = Math.hypot(outDx, outDz) || 1;
    const cross = (inDx / inL) * (outDz / outL) - (inDz / inL) * (outDx / outL);
    if (cross > 0.25) turnSignal = 1;
    else if (cross < -0.25) turnSignal = -1;
  }

  // Update segment index along active path
  let s = cursor.segIdx;
  const maxSeg = path.cum.length - 2;
  if (s > maxSeg) s = maxSeg;
  while (s < maxSeg && path.cum[s + 1] < cursor.distM) s++;
  while (s > 0 && path.cum[s] > cursor.distM) s--;
  cursor.segIdx = s;

  samplePathPoseInto(path, s, cursor.distM, cursor.dir, cursor.laneOffsetM, _poseScratch);
  // Look 8 m ahead along path to derive smooth steering angle for curved avenues
  const aheadDist = Math.max(0, Math.min(path.cum[path.cum.length - 1], cursor.distM + cursor.dir * 8));
  let sAhead = s;
  while (sAhead < maxSeg && path.cum[sAhead + 1] < aheadDist) sAhead++;
  while (sAhead > 0 && path.cum[sAhead] > aheadDist) sAhead--;
  samplePathPoseInto(path, sAhead, aheadDist, cursor.dir, cursor.laneOffsetM, _aheadScratch);

  const yawDeg = ((Math.atan2(_poseScratch.ux, -_poseScratch.uz) * RAD_TO_DEG) % 360 + 360) % 360;
  const cross = _poseScratch.ux * _aheadScratch.uz - _poseScratch.uz * _aheadScratch.ux;
  const steerAngleRad = Math.max(-0.42, Math.min(0.42, Math.asin(Math.max(-1, Math.min(1, cross))) * 0.85));

  return writeStep(
    result,
    _poseScratch.x,
    _poseScratch.z,
    yawDeg,
    cursor.speedMps,
    steerAngleRad,
    braking,
    turnSignal,
    atRedLight,
    false,
  );
}
