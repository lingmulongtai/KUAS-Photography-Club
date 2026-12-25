import type { Box } from './geo.ts';
import type { SpaceMouseCap } from './spacemouse-input.ts';

export type SpaceMouseNavMode = 'earth' | 'drone';
export type SpaceMouseDirection = 'camera' | 'grab';

export interface SpaceMouseSettings {
  mode: SpaceMouseNavMode;
  direction: SpaceMouseDirection;
  speed: number;
  horizonLock: boolean;
  dominant: boolean;
}

export interface SpaceMousePose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
}

export interface GroundPivot {
  x: number;
  y: number;
  z: number;
  dist: number;
  hit: boolean;
}

export const DEFAULT_SPACEMOUSE_SETTINGS: Readonly<SpaceMouseSettings> = {
  mode: 'earth',
  direction: 'camera',
  speed: 1,
  horizonLock: true,
  dominant: false,
};

export const WORLD_BOUNDS = {
  minX: -33500,
  maxX: 12500,
  minZ: -18500,
  maxZ: 19500,
  minAgl: 25,
  maxY: 12000,
} as const;

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Unit forward vector matching scene.ts (`yaw = 0` faces north `-Z`, `yaw = 90` faces east `+X`). */
export function viewForward(yawDeg: number, pitchDeg: number): { x: number; y: number; z: number } {
  const yaw = yawDeg * RAD;
  const pitch = pitchDeg * RAD;
  const cp = Math.cos(pitch);
  return {
    x: Math.sin(yaw) * cp,
    y: Math.sin(pitch),
    z: -Math.cos(yaw) * cp,
  };
}

/** Camera up vector incorporating optional roll angle (degrees, positive banks right). */
export function cameraUpVector(yawDeg: number, pitchDeg: number, rollDeg: number): { x: number; y: number; z: number } {
  if (Math.abs(rollDeg) < 1e-4) return { x: 0, y: 1, z: 0 };
  const yaw = yawDeg * RAD;
  const pitch = pitchDeg * RAD;
  const roll = rollDeg * RAD;
  const sy = Math.sin(yaw);
  const cy = Math.cos(yaw);
  const sp = Math.sin(pitch);
  const cp = Math.cos(pitch);
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  // R0 = (cy, 0, sy), U0 = (-sy * sp, cp, cy * sp)
  return {
    x: -sy * sp * cr + cy * sr,
    y: cp * cr,
    z: cy * sp * cr + sy * sr,
  };
}

/** Intersect the center view ray with the terrain heightfield to locate the Earth pivot point. */
export function findGroundPivot(
  pos: { x: number; y: number; z: number },
  yawDeg: number,
  pitchDeg: number,
  ground: (x: number, z: number) => number,
): GroundPivot {
  const fwd = viewForward(yawDeg, pitchDeg);
  const agl = Math.max(WORLD_BOUNDS.minAgl, pos.y - ground(pos.x, pos.z));
  if (pitchDeg >= -0.5) {
    const d = clamp(agl * 2.5, 120, 2500);
    return {
      x: pos.x + fwd.x * d,
      y: pos.y + fwd.y * d,
      z: pos.z + fwd.z * d,
      dist: d,
      hit: false,
    };
  }

  const estS = agl / Math.max(0.05, -fwd.y);
  const maxDist = clamp(estS * 2.5, 2500, 14000);
  const steps = 24;
  let prevS = 20;

  for (let i = 0; i <= steps; i++) {
    const s = 20 + (maxDist - 20) * Math.pow(i / steps, 1.4);
    const rx = pos.x + fwd.x * s;
    const ry = pos.y + fwd.y * s;
    const rz = pos.z + fwd.z * s;
    if (ry <= ground(rx, rz)) {
      let lo = prevS;
      let hi = s;
      for (let b = 0; b < 6; b++) {
        const mid = 0.5 * (lo + hi);
        const mx = pos.x + fwd.x * mid;
        const my = pos.y + fwd.y * mid;
        const mz = pos.z + fwd.z * mid;
        if (my <= ground(mx, mz)) hi = mid;
        else lo = mid;
      }
      const dist = clamp(hi, 35, 12000);
      return {
        x: pos.x + fwd.x * dist,
        y: pos.y + fwd.y * dist,
        z: pos.z + fwd.z * dist,
        dist,
        hit: true,
      };
    }
    prevS = s;
  }

  const fallbackDist = clamp(estS, 35, 12000);
  return {
    x: pos.x + fwd.x * fallbackDist,
    y: pos.y + fwd.y * fallbackDist,
    z: pos.z + fwd.z * fallbackDist,
    dist: fallbackDist,
    hit: false,
  };
}

/** Adaptive terrain recentering threshold so high-altitude flight stays stutter-free. */
export function recenterThreshold(agl: number): number {
  return Math.max(600, Math.min(2400, agl * 1.2));
}

/** Speed-scaled terrain recentering threshold for high-speed airliner cruise. */
export function airlinerRecenterThreshold(agl: number, speedMps: number): number {
  const safeSpeed = Number.isFinite(speedMps) ? Math.max(0, speedMps) : 0;
  return Math.max(recenterThreshold(agl), Math.min(4000, safeSpeed * 12));
}

/**
 * Advance the 6DoF camera pose one frame using Google Earth Pro-style pivot navigation
 * (`mode === 'earth'`) or free-flight drone navigation (`mode === 'drone'`).
 */
export function stepSpaceMouseCamera(
  pose: SpaceMousePose,
  cap: SpaceMouseCap,
  dt: number,
  settings: SpaceMouseSettings,
  ground: (x: number, z: number) => number,
  reducedMotion = false,
  bounds: Box = [-34000, -19000, 13000, 20000],
): SpaceMousePose {
  const stepDt = Math.min(0.1, Math.max(0, dt));
  if (stepDt === 0) return pose;

  const sign = settings.direction === 'grab' ? -1 : 1;
  const speed = clamp(Number.isFinite(settings.speed) ? settings.speed : 1, 0.25, 3);

  const right = clamp(cap.right, -1, 1) * sign;
  const forward = clamp(cap.forward, -1, 1) * sign;
  const up = clamp(cap.up, -1, 1) * sign;
  const tiltUp = clamp(cap.tiltUp, -1, 1) * sign;
  const rollRight = clamp(cap.rollRight, -1, 1) * sign;
  const twistRight = clamp(cap.twistRight, -1, 1) * sign;

  const agl = Math.max(WORLD_BOUNDS.minAgl, pose.y - ground(pose.x, pose.z));
  const panSpeed = clamp(agl * 1.35 + 25, 45, 3200) * speed;
  const altSpeed = clamp(agl * 1.15 + 22, 35, 2200) * speed;
  const zoomRate = 1.15 * speed;
  const yawSpeed = 72 * speed;
  const pitchSpeed = 52 * speed;
  const rollSpeed = 55 * speed;

  const yawRad = pose.yaw * RAD;
  const hFwdX = Math.sin(yawRad);
  const hFwdZ = -Math.cos(yawRad);
  const hRightX = Math.cos(yawRad);
  const hRightZ = Math.sin(yawRad);
  const fwd = viewForward(pose.yaw, pose.pitch);

  // Step A: Horizontal pan parallel to the ground plane
  let x = pose.x + (hRightX * right + hFwdX * forward) * panSpeed * stepDt;
  let y = pose.y;
  let z = pose.z + (hRightZ * right + hFwdZ * forward) * panSpeed * stepDt;

  // Step B: Zoom along view ray (Earth) or vertical altitude change (Drone)
  let pivotWeight = 0;
  if (settings.mode === 'earth') {
    const t = clamp(-pose.pitch / 8, 0, 1);
    pivotWeight = t * t * (3 - 2 * t);
  }

  const pivot = pivotWeight > 0 ? findGroundPivot({ x, y, z }, pose.yaw, pose.pitch, ground) : null;
  let nextDist = pivot ? pivot.dist : 0;

  if (pivot && pivotWeight > 0) {
    nextDist = clamp(pivot.dist * Math.exp(up * zoomRate * stepDt), 35, 14000);
    const rayDelta = nextDist - pivot.dist;
    const vertDelta = up * altSpeed * stepDt;
    x += -fwd.x * rayDelta * pivotWeight;
    z += -fwd.z * rayDelta * pivotWeight;
    y += -fwd.y * rayDelta * pivotWeight + vertDelta * (1 - pivotWeight);
  } else {
    y += up * altSpeed * stepDt;
  }

  // Step C: Yaw & Pitch (orbit around ground pivot in Earth mode, rotate in place in Drone mode)
  const nextYaw = pose.yaw + twistRight * yawSpeed * stepDt;
  const nextPitch = clamp(pose.pitch + tiltUp * pitchSpeed * stepDt, -88, 85);

  if (pivot && pivotWeight > 0 && (nextYaw !== pose.yaw || nextPitch !== pose.pitch)) {
    const orbitDist = clamp(nextDist, 35, 12000);
    const nextFwd = viewForward(nextYaw, nextPitch);
    const orbitScale = orbitDist * pivotWeight;
    x += (fwd.x - nextFwd.x) * orbitScale;
    y += (fwd.y - nextFwd.y) * orbitScale;
    z += (fwd.z - nextFwd.z) * orbitScale;
  }

  // Step D: Roll / Horizon Lock
  let nextRoll: number;
  if (settings.horizonLock) {
    nextRoll = reducedMotion ? 0 : pose.roll * Math.exp(-10 * stepDt);
    if (Math.abs(nextRoll) < 0.05) nextRoll = 0;
  } else {
    nextRoll = clamp(pose.roll + rollRight * rollSpeed * stepDt, -35, 35);
  }

  // Step E: World & terrain clearance bounds (500 m margin inside travelBounds, matching free-explore.ts)
  x = clamp(x, bounds[0] + 500, bounds[2] - 500);
  z = clamp(z, bounds[1] + 500, bounds[3] - 500);
  const groundY = ground(x, z);
  const minY = groundY + WORLD_BOUNDS.minAgl;
  const maxY = Math.max(WORLD_BOUNDS.maxY, groundY + 4000);
  y = clamp(y, minY, maxY);

  pose.x = x;
  pose.y = y;
  pose.z = z;
  pose.yaw = nextYaw;
  pose.pitch = nextPitch;
  pose.roll = nextRoll;
  return pose;
}

/**
 * Raycast against the terrain heightfield from an arbitrary world origin and direction.
 * Used to answer `hit.lookat` queries from 3DxNLServer during Earth-style navigation.
 */
export function raycastTerrain(
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
  ground: (x: number, z: number) => number,
  maxDist = 20000,
): [number, number, number] | null {
  const [ox, oy, oz] = origin;
  if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(oz)) return null;
  const len = Math.hypot(direction[0], direction[1], direction[2]);
  if (!Number.isFinite(len) || len < 1e-6) return null;
  const dx = direction[0] / len;
  const dy = direction[1] / len;
  const dz = direction[2] / len;

  const limit = Math.max(20, maxDist);
  const steps = 32;
  let prevS = 0;

  for (let i = 0; i <= steps; i++) {
    const s = 10 + (limit - 10) * Math.pow(i / steps, 1.5);
    const rx = ox + dx * s;
    const ry = oy + dy * s;
    const rz = oz + dz * s;
    if (ry <= ground(rx, rz)) {
      let lo = prevS;
      let hi = s;
      for (let b = 0; b < 6; b++) {
        const mid = 0.5 * (lo + hi);
        const mx = ox + dx * mid;
        const my = oy + dy * mid;
        const mz = oz + dz * mid;
        if (my <= ground(mx, mz)) hi = mid;
        else lo = mid;
      }
      const hx = ox + dx * hi;
      const hz = oz + dz * hi;
      return [hx, ground(hx, hz), hz];
    }
    prevS = s;
  }

  return null;
}

/**
 * Decompose a column-major 4x4 camera world matrix (`view.affine`) from 3DxNLServer
 * back into bounded `SpaceMousePose` coordinates.
 */
export function decomposeCameraAffine(
  matrix16: readonly number[],
  ground: (x: number, z: number) => number,
  options: { horizonLock: boolean; fallbackYaw?: number; bounds?: Box },
): SpaceMousePose | null {
  if (matrix16.length !== 16 || !matrix16.every(Number.isFinite)) return null;

  const ux = matrix16[4];
  const uy = matrix16[5];
  const uz = matrix16[6];
  const upLen = Math.hypot(ux, uy, uz);

  const fx = -matrix16[8];
  const fy = -matrix16[9];
  const fz = -matrix16[10];
  const fwdLen = Math.hypot(fx, fy, fz);
  if (upLen < 1e-6 || fwdLen < 1e-6) return null;

  const up = { x: ux / upLen, y: uy / upLen, z: uz / upLen };
  const fwd = { x: fx / fwdLen, y: fy / fwdLen, z: fz / fwdLen };

  const pitch = clamp(Math.asin(clamp(fwd.y, -1, 1)) / RAD, -88, 85);
  const yaw = Math.hypot(fwd.x, fwd.z) > 1e-4 ? Math.atan2(fwd.x, -fwd.z) / RAD : (options.fallbackYaw ?? 0);

  let roll = 0;
  if (!options.horizonLock) {
    const yawRad = yaw * RAD;
    const pitchRad = pitch * RAD;
    const sy = Math.sin(yawRad);
    const cy = Math.cos(yawRad);
    const sp = Math.sin(pitchRad);
    const cp = Math.cos(pitchRad);
    const r0x = cy;
    const r0z = sy;
    const u0x = -sy * sp;
    const u0y = cp;
    const u0z = cy * sp;
    const sinRoll = up.x * r0x + up.z * r0z;
    const cosRoll = up.x * u0x + up.y * u0y + up.z * u0z;
    roll = clamp(Math.atan2(sinRoll, cosRoll) / RAD, -35, 35);
  }

  const bounds = options.bounds ?? [-34000, -19000, 13000, 20000];
  const x = clamp(matrix16[12], bounds[0] + 500, bounds[2] - 500);
  const z = clamp(matrix16[14], bounds[1] + 500, bounds[3] - 500);
  const groundY = ground(x, z);
  const minY = groundY + WORLD_BOUNDS.minAgl;
  const maxY = Math.max(WORLD_BOUNDS.maxY, groundY + 4000);
  const y = clamp(matrix16[13], minY, maxY);

  return { x, y, z, yaw, pitch, roll };
}

/**
 * Estimate live normalized 6DoF cap deflection from consecutive driver `view.affine` matrices
 * so the HUD axis bars reflect movement when driven by 3DxNLServer.
 */
export function affineDeltaToCap(
  prevM: readonly number[] | null,
  nextM: readonly number[],
  dt: number,
  refDist: number,
): SpaceMouseCap {
  const zero: SpaceMouseCap = { right: 0, forward: 0, up: 0, tiltUp: 0, rollRight: 0, twistRight: 0 };
  if (!prevM || prevM.length !== 16 || nextM.length !== 16 || dt <= 1e-4 || !Number.isFinite(dt)) {
    return zero;
  }
  if (!prevM.every(Number.isFinite) || !nextM.every(Number.isFinite)) return zero;

  const norm = (x: number, y: number, z: number) => {
    const l = Math.hypot(x, y, z);
    return l < 1e-6 ? null : { x: x / l, y: y / l, z: z / l };
  };

  const r1 = norm(prevM[0], prevM[1], prevM[2]);
  const u1 = norm(prevM[4], prevM[5], prevM[6]);
  const f1 = norm(-prevM[8], -prevM[9], -prevM[10]);
  const u2 = norm(nextM[4], nextM[5], nextM[6]);
  const f2 = norm(-nextM[8], -nextM[9], -nextM[10]);
  if (!r1 || !u1 || !f1 || !u2 || !f2) return zero;

  const dx = nextM[12] - prevM[12];
  const dy = nextM[13] - prevM[13];
  const dz = nextM[14] - prevM[14];

  const transScale = Math.max(25, Number.isFinite(refDist) ? refDist : 25) * 0.8 * dt;
  const rotScale = 0.8 * dt;
  const dot = (ax: number, ay: number, az: number, v: { x: number; y: number; z: number }) =>
    ax * v.x + ay * v.y + az * v.z;

  return {
    right: clamp(dot(dx, dy, dz, r1) / transScale, -1, 1),
    forward: clamp(dot(dx, dy, dz, f1) / transScale, -1, 1),
    up: clamp(dot(dx, dy, dz, u1) / transScale, -1, 1),
    tiltUp: clamp(dot(f2.x, f2.y, f2.z, u1) / rotScale, -1, 1),
    rollRight: clamp(dot(u2.x, u2.y, u2.z, r1) / rotScale, -1, 1),
    twistRight: clamp(dot(f2.x, f2.y, f2.z, r1) / rotScale, -1, 1),
  };
}
