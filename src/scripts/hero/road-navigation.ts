import { LINE, type LineFeature } from './lines-data.ts';
import { trafficLaneFraction, trafficSegments } from './traffic-access.ts';
import { chooseConnection, trafficJunctions, type Connection } from './traffic-junctions.ts';
import { signalApproaches, signalAspect, type Approach } from './traffic-signals.ts';

/** Road widths in metres for each GSI width rank (matches roads.ts / voxel-vehicles.ts). */
export const NAV_ROAD_WIDTH = [0, 3.2, 5.2, 9.6, 15.0] as const;

/** Left-hand Japanese driving lane offsets as fractions of road width (outer left lane first). */
export const NAV_CAR_LANES = [[], [0], [0.22], [0.23], [0.16, 0.34]] as const;

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

export interface JunctionBezierTurn {
  readonly p0x: number;
  readonly p0z: number;
  readonly p1x: number;
  readonly p1z: number;
  readonly p2x: number;
  readonly p2z: number;
  readonly lengthM: number;
  /** Signed turn direction: -1 = left turn, +1 = right turn, 0 = straight/gentle bend. */
  readonly turnSign: -1 | 0 | 1;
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
 * Control point `P1` is derived from tangent-ray intersection and strictly clamped to stay
 * well-conditioned for shallow, right-angle, and obtuse corners (never NaN or runaway).
 */
export function computeJunctionTurnBezier(
  p0x: number,
  p0z: number,
  inDx: number,
  inDz: number,
  p2x: number,
  p2z: number,
  outDx: number,
  outDz: number,
): JunctionBezierTurn {
  const chordX = p2x - p0x;
  const chordZ = p2z - p0z;
  const chordLen = Math.hypot(chordX, chordZ);

  // Determine signed turn direction (2D cross product in XZ: positive = turning right in our Y-up compass frame).
  // When facing North (0, -1) and turning East (+1, 0): inDx*outDz - inDz*outDx = 0*0 - (-1)*(+1) = +1 (right turn).
  const cross = inDx * outDz - inDz * outDx;
  const turnSign: -1 | 0 | 1 = cross > 0.22 ? 1 : cross < -0.22 ? -1 : 0;

  if (chordLen < 0.25) {
    return {
      p0x,
      p0z,
      p1x: (p0x + p2x) * 0.5,
      p1z: (p0z + p2z) * 0.5,
      p2x,
      p2z,
      lengthM: Math.max(0.5, chordLen),
      turnSign,
    };
  }

  // Intersect incoming ray `P0 + s * inD` with outgoing ray `P2 - u * outD`.
  // Determinant = inDx * (-outDz) - inDz * (-outDx) = -cross.
  let p1x = (p0x + p2x) * 0.5;
  let p1z = (p0z + p2z) * 0.5;
  if (Math.abs(cross) > 0.14) {
    // Solve s * inD + u * outD = P2 - P0
    const s = (chordX * outDz - chordZ * outDx) / cross;
    const minS = chordLen * 0.15;
    const maxS = chordLen * 0.92;
    if (Number.isFinite(s) && s >= minS && s <= maxS) {
      p1x = p0x + inDx * s;
      p1z = p0z + inDz * s;
    } else {
      const clampedS = Math.max(minS, Math.min(maxS, Number.isFinite(s) ? s : chordLen * 0.48));
      const mx = p0x + inDx * clampedS;
      const mz = p0z + inDz * clampedS;
      // Blend toward chord midpoint so awkward offset intersections stay inside the box.
      p1x = mx * 0.65 + ((p0x + p2x) * 0.5) * 0.35;
      p1z = mz * 0.65 + ((p0z + p2z) * 0.5) * 0.35;
    }
  } else {
    // Gentle lane-shift bend: place control point half a chord along incoming tangent.
    const half = chordLen * 0.45;
    p1x = p0x + inDx * half;
    p1z = p0z + inDz * half;
  }

  // Approximate true arc length with a 6-segment polyline sum (accurate to < 0.3% for 90° turns).
  let lengthM = 0;
  let prevX = p0x;
  let prevZ = p0z;
  const STEPS = 6;
  for (let k = 1; k <= STEPS; k++) {
    const t = k / STEPS;
    const omt = 1 - t;
    const x = omt * omt * p0x + 2 * omt * t * p1x + t * t * p2x;
    const z = omt * omt * p0z + 2 * omt * t * p1z + t * t * p2z;
    lengthM += Math.hypot(x - prevX, z - prevZ);
    prevX = x;
    prevZ = z;
  }

  return {
    p0x,
    p0z,
    p1x,
    p1z,
    p2x,
    p2z,
    lengthM: Math.max(1.0, lengthM),
    turnSign,
  };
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
  /** Active smooth Bezier turn across an intersection, or `null` when cruising a straight/curved road segment. */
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
  readonly x: number;
  readonly z: number;
  readonly yawDeg: number;
  readonly speedMps: number;
  readonly steerAngleRad: number;
  readonly braking: boolean;
  readonly turnSignal: -1 | 0 | 1;
  readonly atRedLight: boolean;
  readonly turning: boolean;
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
 * signals for player Auto-Drive (reuses the exact `LINE.road` / `trafficJunctions` / `signalApproaches` graph).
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
      if (cum[n - 1] < 40) continue;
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

function laneOffsetForRank(rank: number, isBike: boolean): number {
  const w = NAV_ROAD_WIDTH[Math.min(4, Math.max(1, rank))];
  const lanes = NAV_CAR_LANES[Math.min(4, Math.max(1, rank))];
  const baseFrac = lanes.length > 0 ? lanes[lanes.length - 1] : 0.22;
  // Bikes hug slightly closer to the left curb edge in Japanese traffic.
  return (isBike ? Math.min(0.42, baseFrac + 0.08) : baseFrac) * w;
}

function samplePathPose(
  path: AutopilotPath,
  segIdx: number,
  distM: number,
  dir: 1 | -1,
  laneOffsetM: number,
): { x: number; z: number; ux: number; uz: number } {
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
  return {
    x: cx + uz * laneOffsetM * frac,
    z: cz - ux * laneOffsetM * frac,
    ux,
    uz,
  };
}

/**
 * Snap a player's vehicle at `(wx, wz, yawDeg)` onto the nearest Kyoto road segment and true
 * Japanese left-hand lane, aligning direction with the vehicle's current heading.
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
          // Prefer avenues (rank 3/4) slightly when equally close.
          const rankBonus = (4 - Math.min(4, path.rank)) * 2.5;
          const score = d + alignBonus + rankBonus;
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
    turn: null,
    rngState: seed,
  };
}

const _bezScratch: BezierEvalOut = { x: 0, z: 0, ux: 0, uz: -1 };

/**
 * Advance a player's lane-following Auto-Drive cursor along Kyoto's roads:
 * obeys traffic lights, decelerates cleanly before white stop bars, and carves smooth
 * quadratic Bezier arcs with blinkers through every intersection.
 */
export function stepRoadAutopilot(
  net: RoadAutopilotNetwork,
  cursor: AutopilotCursor,
  dtRaw: number,
  timeSec: number,
  speedMult = 1.0,
  isBike = false,
): AutopilotStepResult {
  const dt = Math.max(0.001, Math.min(0.08, Number.isFinite(dtRaw) ? dtRaw : 0.016));
  const mult = Math.max(0.5, Math.min(2.2, Number.isFinite(speedMult) ? speedMult : 1.0));
  let path = net.paths[cursor.pathIdx];
  const rankIdx = Math.min(4, Math.max(1, path.rank));
  const cruiseBase = (isBike ? AUTO_SPEED_BIKE_RANK[rankIdx] : AUTO_SPEED_CAR_RANK[rankIdx]) * (0.65 + mult * 0.35);

  let atRedLight = false;
  let braking = false;
  let turnSignal: -1 | 0 | 1 = 0;

  // 1. If currently executing a smooth quadratic Bezier intersection turn
  if (cursor.turn) {
    const turn = cursor.turn;
    const cornerSpeed = Math.max(3.6, cruiseBase * 0.62);
    const accel = cornerSpeed > cursor.speedMps ? 4.5 : -6.5;
    cursor.speedMps = Math.max(2.2, Math.min(cornerSpeed, cursor.speedMps + accel * dt));
    turn.distM += cursor.speedMps * dt;
    turnSignal = turn.turnSign;

    if (turn.distM >= turn.lengthM) {
      const overflow = turn.distM - turn.lengthM;
      cursor.pathIdx = turn.nextPathIdx;
      cursor.dir = turn.nextDir;
      cursor.laneOffsetM = turn.nextLaneOffsetM;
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
      // Approximate front-wheel steer angle from Bezier curvature for realistic wheel & bike lean animation
      const steerAngleRad = turn.turnSign * 0.24 * Math.sin(u * Math.PI);
      return {
        x: _bezScratch.x,
        z: _bezScratch.z,
        yawDeg,
        speedMps: cursor.speedMps,
        steerAngleRad,
        braking: false,
        turnSignal,
        atRedLight: false,
        turning: true,
      };
    }
  }

  // 2. Straight / curved road segment following with traffic-signal obedience
  const totalLen = path.cum[path.cum.length - 1];
  const end: 0 | 1 = cursor.dir > 0 ? 1 : 0;
  const remainingM = end === 1 ? totalLen - cursor.distM : cursor.distM;
  const sigIdx = net.controlled[cursor.pathIdx * 2 + end];

  let targetSpeed = cruiseBase;
  if (sigIdx >= 0) {
    const arm = net.approaches[sigIdx];
    const aspect = signalAspect(timeSec, arm.phase); // 0 = green, 1 = amber, 2 = red
    const stopBarM = arm.line + 2.6;
    if (aspect !== 0 && remainingM >= stopBarM - 0.15 && remainingM < stopBarM + 42) {
      const distToStop = Math.max(0, remainingM - stopBarM);
      // Smooth kinematic braking curve: v = sqrt(2 * a * d) with comfortable city deceleration a = 3.2 m/s²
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

  // Approach intersection gently even on green when within 20 m of a junction
  if (remainingM < 20 && net.junctions[cursor.pathIdx][end].length > 0) {
    targetSpeed = Math.min(targetSpeed, Math.max(5.5, cruiseBase * 0.78));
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
  if (sigIdx >= 0) {
    const arm = net.approaches[sigIdx];
    const aspect = signalAspect(timeSec, arm.phase);
    const stopBarM = arm.line + 2.6;
    if (aspect !== 0 && remainingM >= stopBarM - 0.15) {
      stepM = Math.min(stepM, Math.max(0, remainingM - stopBarM));
      if (remainingM - stepM <= stopBarM + 0.45) {
        cursor.speedMps = Math.min(cursor.speedMps, 0.05);
        atRedLight = true;
        braking = true;
      }
    }
  }

  cursor.distM += cursor.dir * stepM;
  cursor.laneOffsetM = laneOffsetForRank(path.rank, isBike);

  // 3. Reached junction endpoint -> transition via smooth quadratic Bezier turn (or graceful U-turn on dead end)
  const hitEnd = cursor.dir > 0 ? cursor.distM >= totalLen : cursor.distM <= 0;
  if (hitEnd) {
    const pts = path.pts;
    const a = end ? pts.length - 4 : 2;
    const b = end ? pts.length - 2 : 0;
    const rawDx = pts[b] - pts[a];
    const rawDz = pts[b + 1] - pts[a + 1];
    const segL = Math.hypot(rawDx, rawDz) || 1;
    const inDx = rawDx / segL;
    const inDz = rawDz / segL;
    const prevPose = samplePathPose(path, end ? path.cum.length - 2 : 0, end ? totalLen : 0, cursor.dir, cursor.laneOffsetM);

    const next = chooseConnection(net.junctions[cursor.pathIdx][end], inDx, inDz, nextRand(cursor));
    if (next) {
      const nextPath = net.paths[next.path];
      const nextLen = nextPath.cum[nextPath.cum.length - 1];
      const nextDir: 1 | -1 = next.end ? -1 : 1;
      const nextLane = laneOffsetForRank(nextPath.rank, isBike);
      const outLeadM = Math.min(11.0, nextLen * 0.35);
      const nextDistM = next.end ? Math.max(0, nextLen - outLeadM) : Math.min(nextLen, outLeadM);
      let nextSeg = 0;
      while (nextSeg < nextPath.cum.length - 2 && nextPath.cum[nextSeg + 1] < nextDistM) nextSeg++;
      const outPose = samplePathPose(nextPath, nextSeg, nextDistM, nextDir, nextLane);

      const dot = inDx * outPose.ux + inDz * outPose.uz;
      if (dot < 0.96) {
        const bez = computeJunctionTurnBezier(
          prevPose.x,
          prevPose.z,
          inDx,
          inDz,
          outPose.x,
          outPose.z,
          outPose.ux,
          outPose.uz,
        );
        cursor.turn = {
          ...bez,
          distM: Math.min(bez.lengthM * 0.15, Math.max(0.05, stepM * 0.5)),
          nextPathIdx: next.path,
          nextDir,
          nextDistM,
          nextLaneOffsetM: nextLane,
        };
        evalQuadraticBezier(bez.p0x, bez.p0z, bez.p1x, bez.p1z, bez.p2x, bez.p2z, cursor.turn.distM / bez.lengthM, _bezScratch);
        const yawDeg = ((Math.atan2(_bezScratch.ux, -_bezScratch.uz) * RAD_TO_DEG) % 360 + 360) % 360;
        return {
          x: _bezScratch.x,
          z: _bezScratch.z,
          yawDeg,
          speedMps: cursor.speedMps,
          steerAngleRad: bez.turnSign * 0.16,
          braking: false,
          turnSignal: bez.turnSign,
          atRedLight: false,
          turning: true,
        };
      }

      // Straight continuation across junction
      cursor.pathIdx = next.path;
      cursor.dir = nextDir;
      cursor.distM = next.end ? Math.max(0, nextLen - Math.max(0.5, stepM * 0.25)) : Math.min(nextLen, Math.max(0.5, stepM * 0.25));
      cursor.laneOffsetM = nextLane;
      path = nextPath;
    } else {
      // Dead-end turnaround cleanly onto the opposite Japanese left-hand lane
      cursor.dir = cursor.dir > 0 ? -1 : 1;
      cursor.distM = Math.max(0.5, Math.min(totalLen - 0.5, cursor.distM));
    }
  }

  // Update segment index along active path
  let s = cursor.segIdx;
  const maxSeg = path.cum.length - 2;
  if (s > maxSeg) s = maxSeg;
  while (s < maxSeg && path.cum[s + 1] < cursor.distM) s++;
  while (s > 0 && path.cum[s] > cursor.distM) s--;
  cursor.segIdx = s;

  const pose = samplePathPose(path, s, cursor.distM, cursor.dir, cursor.laneOffsetM);
  // Look 8 m ahead along path to derive smooth steering angle for curved avenues
  const aheadDist = Math.max(0, Math.min(path.cum[path.cum.length - 1], cursor.distM + cursor.dir * 8));
  let sAhead = s;
  while (sAhead < maxSeg && path.cum[sAhead + 1] < aheadDist) sAhead++;
  while (sAhead > 0 && path.cum[sAhead] > aheadDist) sAhead--;
  const aheadPose = samplePathPose(path, sAhead, aheadDist, cursor.dir, cursor.laneOffsetM);

  const yawDeg = ((Math.atan2(pose.ux, -pose.uz) * RAD_TO_DEG) % 360 + 360) % 360;
  const cross = pose.ux * aheadPose.uz - pose.uz * aheadPose.ux;
  const steerAngleRad = Math.max(-0.42, Math.min(0.42, Math.asin(Math.max(-1, Math.min(1, cross))) * 0.85));

  return {
    x: pose.x,
    z: pose.z,
    yawDeg,
    speedMps: cursor.speedMps,
    steerAngleRad,
    braking,
    turnSignal,
    atRedLight,
    turning: false,
  };
}
