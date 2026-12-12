import type { Box } from './geo.ts';
import { EXPLORE_CEILING } from './free-explore.ts';
import { viewForward } from './spacemouse-camera.ts';

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

const smooth01 = (x: number, edge0: number, edge1: number) => {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};

const wrapAngle360 = (deg: number) => ((deg % 360) + 360) % 360;
const wrapAngle180 = (deg: number) => ((((deg + 180) % 360) + 360) % 360) - 180;

/** Cruise forward speed at x1.0 speed setting, in metres per second. */
export const BIRD_BASE_SPEED = 22;
/** Speed multiplier while boost (Shift / Space / touch Boost) is held. */
export const BIRD_BOOST_MULT = 2.5;
/** Allowed speed slider range and default value. */
export const BIRD_SPEED_MIN = 0.5;
export const BIRD_SPEED_MAX = 3.0;
export const BIRD_SPEED_DEFAULT = 1.0;

/** Pitch angle limits (degrees: + nose up / climb, - nose down / dive). */
export const BIRD_PITCH_MIN_DEG = -35;
export const BIRD_PITCH_MAX_DEG = 35;
/** Maximum bank angle (degrees: + right wing down / turning right). */
export const BIRD_BANK_MAX_DEG = 45;
/** Maximum turn rate at full bank (degrees per second). */
export const BIRD_YAW_RATE_DEG = 58;

/** Minimum clearance above terrain, buildings, and forest canopy (metres). */
export const BIRD_MIN_CLEARANCE = 12;
/** Vertical band above minimum clearance where aerodynamic push-up begins (metres). */
export const BIRD_SOFT_CLEARANCE_BAND = 24;
/** Target altitude above ground when entering flight from a scenic view (metres). */
export const BIRD_ENTER_AGL = 120;
/** Margin inside travelBounds matching free-explore (metres). */
export const BIRD_BOUNDS_MARGIN = 500;
/** Distance inside the inner boundary where smooth turn-back starts (metres). */
export const BIRD_BOUNDS_TURN_ZONE = 900;
/** Altitude ceiling matching free-explore (metres). */
export const BIRD_CEILING = EXPLORE_CEILING;
/** Extra FOV degrees added at full boost (suppressed under prefers-reduced-motion). */
export const BIRD_BOOST_FOV_DEG = 8;

/** Chase camera rest offset behind and above the bird (metres). */
export const BIRD_CHASE_DIST = 11.5;
export const BIRD_CHASE_HEIGHT = 2.0;
export const BIRD_CHASE_LOOK_AHEAD = 26;

export const DEFAULT_BIRD_BOUNDS: Box = [-34000, -19000, 13000, 20000];

export interface BirdFlightState {
  x: number;
  y: number;
  z: number;
  /** Compass heading in degrees (0 = North/-Z, 90 = East/+X). */
  yawDeg: number;
  /** Pitch in degrees (-35..+35, + = climb, - = dive). */
  pitchDeg: number;
  /** Bank in degrees (-45..+45, + = right bank / right turn). */
  bankDeg: number;
  /** Current forward airspeed in m/s. */
  speed: number;
  /** Smoothed boost state in [0, 1]. */
  boostBlend: number;
  /** Wingbeat oscillator phase in radians. */
  flapPhase: number;
  /** Smoothed wingbeat amplitude in [0, 1] (0 = glide, 1 = full flap). */
  flapAmp: number;
  /** Current world-space velocity components (m/s). */
  vx: number;
  vy: number;
  vz: number;
}

export interface BirdFlightInput {
  /** Horizontal steer in [-1, 1] (-1 = left, +1 = right). */
  steerX: number;
  /** Pitch steer in [-1, 1] (-1 = dive / nose down, +1 = climb / nose up). */
  steerY: number;
  /** Boost held (Shift / Space / touch Boost). */
  boost: boolean;
  /** Speed slider multiplier (clamped to 0.5..3.0). */
  speedMult: number;
}

export interface BirdChaseCameraState {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  camYawDeg: number;
  camYawVel: number;
  camPitchDeg: number;
  camPitchVel: number;
  chaseDist: number;
  chaseDistVel: number;
  /** Critically damped entry-transition residual from initial camera pose to chase slot. */
  entryOx: number;
  entryOy: number;
  entryOz: number;
  entryVx: number;
  entryVy: number;
  entryVz: number;
  entryLookOx: number;
  entryLookOy: number;
  entryLookOz: number;
  entryLookVx: number;
  entryLookVy: number;
  entryLookVz: number;
  fovOffset: number;
  fovVel: number;
  rollDeg: number;
  rollVel: number;
}

/** Clamp and sanitize the persisted speed slider value to [0.5, 3.0]. */
export function clampBirdSpeed(value: number): number {
  if (!Number.isFinite(value)) return BIRD_SPEED_DEFAULT;
  return clamp(value, BIRD_SPEED_MIN, BIRD_SPEED_MAX);
}

/**
 * Create the initial bird state ahead of the current camera heading at a sensible
 * altitude (~120 m AGL, clamped safely above obstacles and below the ceiling).
 */
export function createInitialBirdState(
  camPos: { x: number; y: number; z: number },
  yawDeg: number,
  pitchDeg: number,
  surfaceHeight: (x: number, z: number) => number,
  bounds: Box = DEFAULT_BIRD_BOUNDS,
  speedMult = BIRD_SPEED_DEFAULT,
): BirdFlightState {
  const safeYaw = wrapAngle360(Number.isFinite(yawDeg) ? yawDeg : 0);
  const safePitch = clamp(Number.isFinite(pitchDeg) ? pitchDeg * 0.4 : 0, -12, 12);
  const yawRad = safeYaw * RAD;
  const sinY = Math.sin(yawRad);
  const cosY = Math.cos(yawRad);

  const minX = bounds[0] + BIRD_BOUNDS_MARGIN;
  const maxX = bounds[2] - BIRD_BOUNDS_MARGIN;
  const minZ = bounds[1] + BIRD_BOUNDS_MARGIN;
  const maxZ = bounds[3] - BIRD_BOUNDS_MARGIN;

  const spawnX = clamp(camPos.x + sinY * BIRD_CHASE_DIST, minX, maxX);
  const spawnZ = clamp(camPos.z - cosY * BIRD_CHASE_DIST, minZ, maxZ);
  const floor = surfaceHeight(spawnX, spawnZ);
  const camAgl = camPos.y - floor;
  // Use ~120 m AGL by default; if the user is already flying low or moderately high
  // in free-explore (35..260 m AGL), stay close to the camera's height so entry feels natural.
  const desiredAgl =
    camAgl >= 35 && camAgl <= 260
      ? clamp(camAgl - BIRD_CHASE_HEIGHT, BIRD_MIN_CLEARANCE + 8, 250)
      : BIRD_ENTER_AGL;
  const spawnY = clamp(floor + desiredAgl, floor + BIRD_MIN_CLEARANCE + 4, BIRD_CEILING - 20);

  const speed = BIRD_BASE_SPEED * clampBirdSpeed(speedMult);
  const fwd = viewForward(safeYaw, safePitch);
  return {
    x: spawnX,
    y: spawnY,
    z: spawnZ,
    yawDeg: safeYaw,
    pitchDeg: safePitch,
    bankDeg: 0,
    speed,
    boostBlend: 0,
    flapPhase: 0,
    flapAmp: 0,
    vx: fwd.x * speed,
    vy: fwd.y * speed,
    vz: fwd.z * speed,
  };
}

/**
 * Compute smooth inward turn-back steering when the bird approaches the horizontal bounds.
 * Returns { steer, weight } where weight in [0, 1] blends out user outward steering.
 */
function computeBoundsTurnBack(
  x: number,
  z: number,
  yawDeg: number,
  bounds: Box,
): { steer: number; weight: number } {
  const minX = bounds[0] + BIRD_BOUNDS_MARGIN;
  const maxX = bounds[2] - BIRD_BOUNDS_MARGIN;
  const minZ = bounds[1] + BIRD_BOUNDS_MARGIN;
  const maxZ = bounds[3] - BIRD_BOUNDS_MARGIN;
  const zone = Math.min(BIRD_BOUNDS_TURN_ZONE, Math.max(120, Math.min(maxX - minX, maxZ - minZ) * 0.25));

  let nx = 0;
  let nz = 0;
  if (x - minX < zone) nx += 1 - smooth01(x - minX, 0, zone);
  if (maxX - x < zone) nx -= 1 - smooth01(maxX - x, 0, zone);
  if (z - minZ < zone) nz += 1 - smooth01(z - minZ, 0, zone);
  if (maxZ - z < zone) nz -= 1 - smooth01(maxZ - z, 0, zone);

  const mag = Math.hypot(nx, nz);
  if (mag < 1e-4) return { steer: 0, weight: 0 };

  const inX = nx / mag;
  const inZ = nz / mag;
  const yawRad = yawDeg * RAD;
  const fwdX = Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);
  const inwardDot = fwdX * inX + fwdZ * inZ;
  if (inwardDot > 0.55) return { steer: 0, weight: 0 };

  const desiredYaw = wrapAngle360(Math.atan2(inX, -inZ) / RAD);
  let delta = wrapAngle180(desiredYaw - yawDeg);
  // Break exact 180-degree head-on symmetry consistently so the bird banks cleanly instead of dithering.
  if (Math.abs(Math.abs(delta) - 180) < 1) delta = 180;
  const steer = clamp(delta / 38, -1, 1);
  const proximity = clamp(mag, 0, 1);
  const headingWeight = 1 - smooth01(inwardDot, -0.2, 0.55);
  return { steer, weight: clamp(proximity * headingWeight * 1.25, 0, 1) };
}

/**
 * Advance the arcade bird flight model by `dtSec` seconds.
 * Handles speed/boost, bank->yaw turning, pitch limits, auto-levelling,
 * soft terrain/building clearance (strictly >= 12 m), ceiling, and bounds turn-back.
 */
export function stepBirdFlight(
  state: BirdFlightState,
  input: BirdFlightInput,
  dtSec: number,
  surfaceHeight: (x: number, z: number) => number,
  bounds: Box = DEFAULT_BIRD_BOUNDS,
): BirdFlightState {
  const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
  if (dt <= 0) return state;

  const speedMult = clampBirdSpeed(input.speedMult);
  const rawSteerX = Number.isFinite(input.steerX) ? clamp(input.steerX, -1, 1) : 0;
  const rawSteerY = Number.isFinite(input.steerY) ? clamp(input.steerY, -1, 1) : 0;

  // 1. Bounds turn-back blends smoothly over user steering near map boundaries.
  const turnBack = computeBoundsTurnBack(state.x, state.z, state.yawDeg, bounds);
  const effectiveSteerX =
    turnBack.weight > 0.01
      ? rawSteerX * (1 - turnBack.weight) + turnBack.steer * turnBack.weight
      : rawSteerX;

  // 2. Bank angle with gentle auto-levelling when idle, driving yaw rate.
  if (Math.abs(effectiveSteerX) > 0.01) {
    const targetBank = clamp(effectiveSteerX, -1, 1) * BIRD_BANK_MAX_DEG;
    const bankAlpha = 1 - Math.exp(-6.5 * dt);
    state.bankDeg += (targetBank - state.bankDeg) * bankAlpha;
  } else {
    state.bankDeg *= Math.exp(-3.2 * dt);
    if (Math.abs(state.bankDeg) < 0.02) state.bankDeg = 0;
  }
  state.bankDeg = clamp(state.bankDeg, -BIRD_BANK_MAX_DEG, BIRD_BANK_MAX_DEG);

  const yawRate = (state.bankDeg / BIRD_BANK_MAX_DEG) * BIRD_YAW_RATE_DEG;
  state.yawDeg = wrapAngle360(state.yawDeg + yawRate * dt);

  // 3. Pitch angle with limits (+-35 deg) and gentle auto-levelling toward level cruise.
  if (Math.abs(rawSteerY) > 0.01) {
    const targetPitch = clamp(rawSteerY, -1, 1) * BIRD_PITCH_MAX_DEG;
    const pitchAlpha = 1 - Math.exp(-3.8 * dt);
    state.pitchDeg += (targetPitch - state.pitchDeg) * pitchAlpha;
  } else {
    state.pitchDeg *= Math.exp(-1.8 * dt);
    if (Math.abs(state.pitchDeg) < 0.02) state.pitchDeg = 0;
  }

  // Softly level pitch near the altitude ceiling so we glide under EXPLORE_CEILING smoothly.
  const ceilingHeadroom = BIRD_CEILING - state.y;
  if (ceilingHeadroom < 140 && state.pitchDeg > 0) {
    const maxClimbNearCeiling = BIRD_PITCH_MAX_DEG * smooth01(ceilingHeadroom, 0, 140);
    state.pitchDeg = Math.min(state.pitchDeg, maxClimbNearCeiling);
  }

  // 4. Anticipatory terrain/building clearance (soft cushion before hard 12 m floor).
  const yawRad = state.yawDeg * RAD;
  const sinY = Math.sin(yawRad);
  const cosY = Math.cos(yawRad);
  const floorHere = surfaceHeight(state.x, state.z);
  const look1 = Math.max(24, state.speed * 0.75);
  const look2 = Math.max(58, state.speed * 1.65);
  const floorAhead1 = surfaceHeight(state.x + sinY * look1, state.z - cosY * look1);
  const floorAhead2 = surfaceHeight(state.x + sinY * look2, state.z - cosY * look2);
  const anticipatedSurface = Math.max(floorHere, floorAhead1 - 3, floorAhead2 - 12);
  const safeTargetY = anticipatedSurface + BIRD_MIN_CLEARANCE;

  let softLiftVy = 0;
  const marginAboveSafe = state.y - safeTargetY;
  if (marginAboveSafe < BIRD_SOFT_CLEARANCE_BAND) {
    const cushion = 1 - clamp(marginAboveSafe / BIRD_SOFT_CLEARANCE_BAND, 0, 1);
    const cushionSq = cushion * cushion;
    const minRecoveryPitch = cushionSq * 22;
    if (state.pitchDeg < minRecoveryPitch) {
      const pullAlpha = 1 - Math.exp(-(4.5 + 8 * cushion) * dt);
      state.pitchDeg += (minRecoveryPitch - state.pitchDeg) * pullAlpha;
    }
    softLiftVy = cushionSq * Math.max(18, state.speed * 0.45);
  }
  state.pitchDeg = clamp(state.pitchDeg, BIRD_PITCH_MIN_DEG, BIRD_PITCH_MAX_DEG);

  // 5. Speed & boost smoothing (exact x2.5 at level flight; subtle gravity assist in dives/climbs).
  const boostTarget = input.boost ? 1 : 0;
  const boostRate = input.boost ? 6.5 : 4.2;
  state.boostBlend += (boostTarget - state.boostBlend) * (1 - Math.exp(-boostRate * dt));
  if (state.boostBlend < 0.001) state.boostBlend = 0;
  if (state.boostBlend > 0.999) state.boostBlend = 1;

  const pitchSpeedFactor = 1 - Math.sin(state.pitchDeg * RAD) * 0.16;
  const targetSpeed =
    BIRD_BASE_SPEED *
    speedMult *
    (1 + (BIRD_BOOST_MULT - 1) * state.boostBlend) *
    pitchSpeedFactor;
  state.speed += (targetSpeed - state.speed) * (1 - Math.exp(-5.5 * dt));

  // 6. Integrate position and enforce hard clearance, ceiling, and horizontal bounds invariants.
  const fwd = viewForward(state.yawDeg, state.pitchDeg);
  const vx = fwd.x * state.speed;
  const vy = fwd.y * state.speed + softLiftVy;
  const vz = fwd.z * state.speed;

  const minX = bounds[0] + BIRD_BOUNDS_MARGIN;
  const maxX = bounds[2] - BIRD_BOUNDS_MARGIN;
  const minZ = bounds[1] + BIRD_BOUNDS_MARGIN;
  const maxZ = bounds[3] - BIRD_BOUNDS_MARGIN;

  const prevX = state.x;
  const prevY = state.y;
  const prevZ = state.z;

  state.x = clamp(state.x + vx * dt, minX, maxX);
  state.z = clamp(state.z + vz * dt, minZ, maxZ);
  state.y += vy * dt;

  const nextFloor = surfaceHeight(state.x, state.z);
  const minY = nextFloor + BIRD_MIN_CLEARANCE;
  if (state.y < minY) {
    state.y = minY;
    if (state.pitchDeg < 2) state.pitchDeg = 2;
  }
  if (state.y > BIRD_CEILING) {
    state.y = BIRD_CEILING;
    if (state.pitchDeg > 0) state.pitchDeg = 0;
  }

  state.vx = (state.x - prevX) / dt;
  state.vy = (state.y - prevY) / dt;
  state.vz = (state.z - prevZ) / dt;

  // 7. Wing flapping: vigorous on climb/boost, graceful steady glide on cruise/dive.
  const climbEffort = smooth01(state.pitchDeg, 2.5, 24);
  const diveTuck = smooth01(-state.pitchDeg, 4, 22);
  const targetAmp = clamp(Math.max(climbEffort * 0.92, state.boostBlend) * (1 - diveTuck * 0.7), 0, 1);
  const ampRate = targetAmp > state.flapAmp ? 5.5 : 3.2;
  state.flapAmp += (targetAmp - state.flapAmp) * (1 - Math.exp(-ampRate * dt));
  if (state.flapAmp < 0.004 && targetAmp === 0) state.flapAmp = 0;

  if (state.flapAmp > 0.01) {
    const flapHz = 2.4 + 2.2 * Math.max(climbEffort, state.boostBlend);
    state.flapPhase = (state.flapPhase + flapHz * Math.PI * 2 * dt) % (Math.PI * 2);
  } else {
    // Settle phase smoothly toward 0 so wings hold level rather than freezing mid-stroke.
    const dPhase = Math.atan2(Math.sin(state.flapPhase), Math.cos(state.flapPhase));
    state.flapPhase -= dPhase * (1 - Math.exp(-6 * dt));
  }

  return state;
}

/**
 * Analytical critically damped spring with target-velocity feedforward:
 * zero steady-state lag when chasing a constant-velocity bird, zero overshoot, C1 smooth.
 */
export function stepCriticallyDampedSpring(
  current: number,
  velocity: number,
  target: number,
  targetVelocity: number,
  omega: number,
  dt: number,
): { value: number; velocity: number } {
  if (dt <= 0 || !Number.isFinite(dt)) return { value: current, velocity };
  const w = Math.max(0.1, omega);
  const e = Math.exp(-w * dt);
  const diff = current - target;
  const relVel = velocity - targetVelocity;
  const nextDiff = (diff + (relVel + w * diff) * dt) * e;
  const nextRelVel = (relVel - w * (relVel + w * diff) * dt) * e;
  return {
    value: target + nextDiff,
    velocity: targetVelocity + nextRelVel,
  };
}

/** Highest the chase camera looks up while the bird climbs (degrees). */
export const BIRD_CHASE_MAX_LOOK_UP_DEG = 10;

/** Chase-camera pitch for a bird pitch: dives follow closely, climbs only partly so the ground stays visible. */
export function chaseCamPitch(birdPitchDeg: number): number {
  return birdPitchDeg * (birdPitchDeg > 0 ? 0.3 : 0.7);
}

/** Compute desired chase-camera anchor behind and slightly above the bird using angular coordinates. */
export function computeBirdChaseTarget(
  bird: BirdFlightState,
  surfaceHeight: (x: number, z: number) => number,
  camYawDeg = bird.yawDeg,
  camPitchDeg = chaseCamPitch(bird.pitchDeg),
  chaseDist = BIRD_CHASE_DIST,
): {
  posX: number;
  posY: number;
  posZ: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  rollDeg: number;
} {
  const fwd = viewForward(camYawDeg, camPitchDeg);
  const rawX = bird.x - fwd.x * chaseDist;
  const rawZ = bird.z - fwd.z * chaseDist;
  const floorCam = surfaceHeight(rawX, rawZ);
  const rawY = Math.max(floorCam + 5, bird.y - fwd.y * chaseDist + BIRD_CHASE_HEIGHT);

  const lookYaw = wrapAngle360(camYawDeg + wrapAngle180(bird.yawDeg - camYawDeg) * 0.65);
  // Climbing never tilts the view past ~10° up, so the horizon (not only sky) stays in frame.
  const lookPitch = Math.min(BIRD_CHASE_MAX_LOOK_UP_DEG, camPitchDeg + (bird.pitchDeg - camPitchDeg) * 0.5);
  const lookFwd = viewForward(lookYaw, lookPitch);
  return {
    posX: rawX,
    posY: rawY,
    posZ: rawZ,
    lookX: bird.x + lookFwd.x * BIRD_CHASE_LOOK_AHEAD,
    lookY: bird.y + lookFwd.y * BIRD_CHASE_LOOK_AHEAD + 0.45,
    lookZ: bird.z + lookFwd.z * BIRD_CHASE_LOOK_AHEAD,
    // Keep horizon calm with a subtle 10% sympathetic bank lean.
    rollDeg: bird.bankDeg * 0.10,
  };
}

/**
 * Initialize chase camera state from the exact previous camera pose and velocity
 * so entering flight has zero positional or velocity snap.
 */
export function createBirdChaseCamera(
  camPos: { x: number; y: number; z: number },
  camLookDir: { x: number; y: number; z: number },
  initialVel: { vx: number; vy: number; vz: number } = { vx: 0, vy: 0, vz: 0 },
  bird?: BirdFlightState,
  surfaceHeight: (x: number, z: number) => number = () => 0,
): BirdChaseCameraState {
  const len = Math.hypot(camLookDir.x, camLookDir.y, camLookDir.z) || 1;
  const dx = camLookDir.x / len;
  const dy = camLookDir.y / len;
  const dz = camLookDir.z / len;
  const lookDist = BIRD_CHASE_DIST + BIRD_CHASE_LOOK_AHEAD;
  const initLookX = camPos.x + dx * lookDist;
  const initLookY = camPos.y + dy * lookDist;
  const initLookZ = camPos.z + dz * lookDist;

  const initYaw = bird ? bird.yawDeg : wrapAngle360(Math.atan2(dx, -dz) / RAD);
  const initPitch = bird ? chaseCamPitch(bird.pitchDeg) : clamp(Math.asin(clamp(dy, -1, 1)) / RAD, -35, 35);
  const ideal = bird
    ? computeBirdChaseTarget(bird, surfaceHeight, initYaw, initPitch, BIRD_CHASE_DIST)
    : { posX: camPos.x, posY: camPos.y, posZ: camPos.z, lookX: initLookX, lookY: initLookY, lookZ: initLookZ };
  const bvx = bird?.vx ?? 0;
  const bvy = bird?.vy ?? 0;
  const bvz = bird?.vz ?? 0;

  return {
    x: camPos.x,
    y: camPos.y,
    z: camPos.z,
    vx: initialVel.vx,
    vy: initialVel.vy,
    vz: initialVel.vz,
    lookX: initLookX,
    lookY: initLookY,
    lookZ: initLookZ,
    camYawDeg: initYaw,
    camYawVel: 0,
    camPitchDeg: initPitch,
    camPitchVel: 0,
    chaseDist: BIRD_CHASE_DIST,
    chaseDistVel: 0,
    entryOx: camPos.x - ideal.posX,
    entryOy: camPos.y - ideal.posY,
    entryOz: camPos.z - ideal.posZ,
    entryVx: initialVel.vx - bvx,
    entryVy: initialVel.vy - bvy,
    entryVz: initialVel.vz - bvz,
    entryLookOx: initLookX - ideal.lookX,
    entryLookOy: initLookY - ideal.lookY,
    entryLookOz: initLookZ - ideal.lookZ,
    entryLookVx: initialVel.vx - bvx,
    entryLookVy: initialVel.vy - bvy,
    entryLookVz: initialVel.vz - bvz,
    fovOffset: 0,
    fovVel: 0,
    rollDeg: 0,
    rollVel: 0,
  };
}

/** Step the critically damped angular chase camera behind the bird. */
export function stepBirdChaseCamera(
  cam: BirdChaseCameraState,
  bird: BirdFlightState,
  dtSec: number,
  surfaceHeight: (x: number, z: number) => number,
  reducedMotion: boolean,
): BirdChaseCameraState {
  const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
  if (dt <= 0) return cam;

  const prevX = cam.x;
  const prevY = cam.y;
  const prevZ = cam.z;

  // Angular critically damped springs keep the bird framed at constant distance even during high-speed turns.
  const birdYawRate = (bird.bankDeg / BIRD_BANK_MAX_DEG) * BIRD_YAW_RATE_DEG;
  const yawDiff = wrapAngle180(cam.camYawDeg - bird.yawDeg);
  const syaw = stepCriticallyDampedSpring(yawDiff, cam.camYawVel, 0, -birdYawRate * 0.45, 7.2, dt);
  cam.camYawDeg = wrapAngle360(bird.yawDeg + syaw.value);
  cam.camYawVel = syaw.velocity;

  const targetPitch = chaseCamPitch(bird.pitchDeg);
  const spitch = stepCriticallyDampedSpring(cam.camPitchDeg, cam.camPitchVel, targetPitch, 0, 6.2, dt);
  cam.camPitchDeg = clamp(spitch.value, -45, 45);
  cam.camPitchVel = spitch.velocity;

  const targetDist = BIRD_CHASE_DIST + (reducedMotion ? 0 : bird.boostBlend * 1.5);
  const sdist = stepCriticallyDampedSpring(cam.chaseDist, cam.chaseDistVel, targetDist, 0, 6.0, dt);
  cam.chaseDist = clamp(sdist.value, 9, 16);
  cam.chaseDistVel = sdist.velocity;

  // Smoothly decay any entry-transition residual offset to zero with zero snap.
  const entryOmega = 5.4;
  const ex = stepCriticallyDampedSpring(cam.entryOx, cam.entryVx, 0, 0, entryOmega, dt);
  const ey = stepCriticallyDampedSpring(cam.entryOy, cam.entryVy, 0, 0, entryOmega, dt);
  const ez = stepCriticallyDampedSpring(cam.entryOz, cam.entryVz, 0, 0, entryOmega, dt);
  cam.entryOx = ex.value;
  cam.entryVx = ex.velocity;
  cam.entryOy = ey.value;
  cam.entryVy = ey.velocity;
  cam.entryOz = ez.value;
  cam.entryVz = ez.velocity;

  const elx = stepCriticallyDampedSpring(cam.entryLookOx, cam.entryLookVx, 0, 0, entryOmega, dt);
  const ely = stepCriticallyDampedSpring(cam.entryLookOy, cam.entryLookVy, 0, 0, entryOmega, dt);
  const elz = stepCriticallyDampedSpring(cam.entryLookOz, cam.entryLookVz, 0, 0, entryOmega, dt);
  cam.entryLookOx = elx.value;
  cam.entryLookVx = elx.velocity;
  cam.entryLookOy = ely.value;
  cam.entryLookVy = ely.velocity;
  cam.entryLookOz = elz.value;
  cam.entryLookVz = elz.velocity;

  const target = computeBirdChaseTarget(bird, surfaceHeight, cam.camYawDeg, cam.camPitchDeg, cam.chaseDist);
  cam.x = target.posX + cam.entryOx;
  cam.z = target.posZ + cam.entryOz;
  cam.y = Math.max(surfaceHeight(cam.x, cam.z) + 5, target.posY + cam.entryOy);

  cam.lookX = target.lookX + cam.entryLookOx;
  cam.lookY = target.lookY + cam.entryLookOy;
  cam.lookZ = target.lookZ + cam.entryLookOz;

  cam.vx = (cam.x - prevX) / dt;
  cam.vy = (cam.y - prevY) / dt;
  cam.vz = (cam.z - prevZ) / dt;

  const targetFovOffset = reducedMotion ? 0 : BIRD_BOOST_FOV_DEG * bird.boostBlend;
  const sf = stepCriticallyDampedSpring(cam.fovOffset, cam.fovVel, targetFovOffset, 0, 7.0, dt);
  cam.fovOffset = reducedMotion ? 0 : sf.value;
  cam.fovVel = reducedMotion ? 0 : sf.velocity;

  const targetRoll = reducedMotion ? 0 : target.rollDeg;
  const sr = stepCriticallyDampedSpring(cam.rollDeg, cam.rollVel, targetRoll, 0, 6.5, dt);
  cam.rollDeg = reducedMotion ? 0 : sr.value;
  cam.rollVel = reducedMotion ? 0 : sr.velocity;

  return cam;
}
