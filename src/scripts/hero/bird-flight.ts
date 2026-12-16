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

/** Minimum clearance above terrain, buildings, and forest canopy during flight (metres). */
export const BIRD_MIN_CLEARANCE = 12;
/** Vertical band above minimum clearance where aerodynamic push-up begins (metres). */
export const BIRD_SOFT_CLEARANCE_BAND = 24;
/** Height of the eagle torso center above the perch surface when standing (metres). */
export const EAGLE_PERCH_HEIGHT = 0.72;
/** Target altitude above ground when entering flight from a scenic view (metres). */
export const BIRD_ENTER_AGL = 120;
/** Margin inside travelBounds matching free-explore (metres). */
export const BIRD_BOUNDS_MARGIN = 500;
/** Distance inside the inner boundary where smooth turn-back starts (metres). */
export const BIRD_BOUNDS_TURN_ZONE = 900;
/** Altitude ceiling matching free-explore (metres). */
export const BIRD_CEILING = EXPLORE_CEILING;
/** Extra FOV degrees added at full 1x boost (suppressed under prefers-reduced-motion). */
export const BIRD_BOOST_FOV_DEG = 8;
/** Maximum total dynamic FOV widening across speed, boost, low-altitude rush, and cloud fly-through. */
export const BIRD_MAX_FOV_OFFSET_DEG = 15;
/** Maximum camera bank angle (degrees) following full turn rate. */
export const BIRD_CAM_BANK_MAX_DEG = 12.5;

/** Chase camera rest offset behind and above the eagle (metres). */
export const BIRD_CHASE_DIST = 11.5;
export const BIRD_CHASE_HEIGHT = 2.0;
export const BIRD_CHASE_LOOK_AHEAD = 26;
/** Closer scenic chase distance when perched/landed (metres), keeping whole eagle & talons cleanly framed above HUD. */
export const EAGLE_PERCH_CHASE_DIST = 8.4;
export const EAGLE_PERCH_CHASE_HEIGHT = 2.05;

export const DEFAULT_BIRD_BOUNDS: Box = [-34000, -19000, 13000, 20000];

export type EagleFlightPhase = 'flying' | 'flaring' | 'landed' | 'takeoff';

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
  /** Stored kinetic speed bonus from diving, traded smoothly for climb height on pull-up (m/s). */
  swoopSpeed: number;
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
  /** Flight lifecycle phase: soaring, landing flare, standing perched, or launching takeoff. */
  phase: EagleFlightPhase;
  /** Current ridge/thermal updraft lift (m/s, >= 0). */
  thermalLift: number;
  /** Smoothed wing-tuck posture in [0, 1] during fast dives/stoops. */
  diveTuck: number;
  /** Smoothed airbrake wing-spread & primary splay posture in [0, 1] when slowing or flaring. */
  spreadBrake: number;
  /** Smoothed tail feather fan spread in [0, 1]. */
  tailFan: number;
  /** Tail vertical airbrake tilt in [-1, 1] (negative = pitched down as airbrake). */
  tailPitch: number;
  /** Aeroelastic wingtip load flex in [0, 1] during turns, thermals, and flare. */
  wingLoad: number;
  /** Smoothed fold/stand posture blend in [0, 1] (0 = airborne, 1 = perched upright). */
  perchBlend: number;
  /** Time spent in the current phase (seconds). */
  phaseTime: number;
}

export interface BirdFlightInput {
  /** Horizontal steer in [-1, 1] (-1 = left, +1 = right). */
  steerX: number;
  /** Pitch steer in [-1, 1] (-1 = dive / nose down, +1 = climb / nose up). */
  steerY: number;
  /** Boost / power wingbeat held (Shift / Space / touch Boost). Also triggers takeoff when landed. */
  boost: boolean;
  /** Speed slider multiplier (clamped to 0.5..3.0). */
  speedMult: number;
  /** Optional cloud fly-through rush factor in [0, 1] for a slight tailwind surge. */
  cloudRush?: number;
  /** Hold to spread wings/tail as airbrake and initiate landing flare onto terrain/rooftops/trees. */
  brake?: boolean;
  /** Explicit takeoff pulse when perched. */
  takeoff?: boolean;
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
 * Estimate ridge/thermal updraft lift (m/s) from terrain slope and circling flight.
 * Returns 0 over flat level terrain so flat-ground kinematics remain predictable,
 * and gentle lift (+0.4..+2.4 m/s) along mountain slopes and thermal circles.
 */
export function computeEagleThermalLift(
  x: number,
  y: number,
  z: number,
  bankDeg: number,
  terrainHeight: (x: number, z: number) => number,
  centerTerrainHeight?: number,
): number {
  const h0 = centerTerrainHeight ?? terrainHeight(x, z);
  const agl = y - h0;
  if (agl < 16 || agl > 420) return 0;

  // Sample local terrain gradient across 28 m to detect mountain ridges (Higashiyama, Arashiyama, Hiei).
  const span = 28;
  const gx = (terrainHeight(x + span, z) - terrainHeight(x - span, z)) / (span * 2);
  const gz = (terrainHeight(x, z + span) - terrainHeight(x, z - span)) / (span * 2);
  const slope = Math.hypot(gx, gz);
  const ridgeAltFactor = smooth01(agl, 16, 55) * (1 - smooth01(agl, 220, 420));
  const ridgeLift = smooth01(slope, 0.14, 0.55) * 2.3 * ridgeAltFactor;

  // Gentle thermal lift when circling steadily over slopes or foothills.
  const bankFactor = smooth01(Math.abs(bankDeg), 16, 36);
  const thermalLift = bankFactor * smooth01(slope, 0.06, 0.25) * 0.9 * ridgeAltFactor;

  return clamp(ridgeLift + thermalLift, 0, 2.6);
}

/**
 * Create the initial eagle state ahead of the current camera heading at a sensible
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
    swoopSpeed: 0,
    boostBlend: 0,
    flapPhase: 0,
    flapAmp: 0,
    vx: fwd.x * speed,
    vy: fwd.y * speed,
    vz: fwd.z * speed,
    phase: 'flying',
    thermalLift: 0,
    diveTuck: 0,
    spreadBrake: 0,
    tailFan: 0.3,
    tailPitch: 0,
    wingLoad: 0.15,
    perchBlend: 0,
    phaseTime: 0,
  };
}

/**
 * Compute smooth inward turn-back steering when the eagle approaches the horizontal bounds.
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
  // Break exact 180-degree head-on symmetry consistently so the eagle banks cleanly instead of dithering.
  if (Math.abs(Math.abs(delta) - 180) < 1) delta = 180;
  const steer = clamp(delta / 38, -1, 1);
  const proximity = clamp(mag, 0, 1);
  const headingWeight = 1 - smooth01(inwardDot, -0.2, 0.55);
  return { steer, weight: clamp(proximity * headingWeight * 1.25, 0, 1) };
}

/** Compute coordinated yaw rate (deg/s) from current bank angle. */
export function computeEagleYawRateDeg(bankDeg: number): number {
  const frac = clamp(bankDeg / BIRD_BANK_MAX_DEG, -1, 1);
  // Slightly progressive curve: gentle subtle turns at small bank, crisp carving at full bank.
  return (frac * 0.78 + Math.sign(frac) * frac * frac * 0.22) * BIRD_YAW_RATE_DEG;
}

/**
 * Advance the eagle soaring/gliding/landing flight model by `dtSec` seconds.
 * Handles soaring energy & gentle glide sink, ridge/thermal lift, coordinated banking
 * (with slight nose-down in steep banks), wing/tail pose dynamics, flare landing onto
 * terrain/rooftops/trees, standing perch, takeoff flap launch, ceiling, and bounds turn-back.
 */
export function stepBirdFlight(
  state: BirdFlightState,
  input: BirdFlightInput,
  dtSec: number,
  surfaceHeight: (x: number, z: number) => number,
  bounds: Box = DEFAULT_BIRD_BOUNDS,
  terrainHeight?: (x: number, z: number) => number,
): BirdFlightState {
  const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
  if (dt <= 0) return state;

  // Backwards-compatible defaults for state objects constructed externally
  if (!state.phase) state.phase = 'flying';
  if (!Number.isFinite(state.phaseTime)) state.phaseTime = 0;
  if (!Number.isFinite(state.perchBlend)) state.perchBlend = 0;
  if (!Number.isFinite(state.diveTuck)) state.diveTuck = 0;
  if (!Number.isFinite(state.spreadBrake)) state.spreadBrake = 0;
  if (!Number.isFinite(state.tailFan)) state.tailFan = 0.3;
  if (!Number.isFinite(state.tailPitch)) state.tailPitch = 0;
  if (!Number.isFinite(state.wingLoad)) state.wingLoad = 0.15;
  if (!Number.isFinite(state.thermalLift)) state.thermalLift = 0;

  state.phaseTime += dt;

  const speedMult = clampBirdSpeed(input.speedMult);
  const rawSteerX = Number.isFinite(input.steerX) ? clamp(input.steerX, -1, 1) : 0;
  const rawSteerY = Number.isFinite(input.steerY) ? clamp(input.steerY, -1, 1) : 0;
  const braking = Boolean(input.brake);

  // ── 1. LANDED / PERCHED STATE ─────────────────────────────────────────────
  if (state.phase === 'landed') {
    const floorHere = surfaceHeight(state.x, state.z);
    state.y = floorHere + EAGLE_PERCH_HEIGHT;
    state.speed = 0;
    state.swoopSpeed = 0;
    state.vx = 0;
    state.vy = 0;
    state.vz = 0;
    state.boostBlend *= Math.exp(-6 * dt);
    state.bankDeg *= Math.exp(-8 * dt);
    state.pitchDeg *= Math.exp(-8 * dt);
    state.thermalLift = 0;

    // Gentle turning in place while perched so the player can look across the city
    if (Math.abs(rawSteerX) > 0.05) {
      state.yawDeg = wrapAngle360(state.yawDeg + rawSteerX * 52 * dt);
    }

    state.perchBlend += (1 - state.perchBlend) * (1 - Math.exp(-5.5 * dt));
    state.diveTuck *= Math.exp(-6 * dt);
    state.spreadBrake *= Math.exp(-5 * dt);
    state.tailFan += (0.18 - state.tailFan) * (1 - Math.exp(-5 * dt));
    state.tailPitch *= Math.exp(-5 * dt);
    state.wingLoad *= Math.exp(-6 * dt);
    state.flapAmp *= Math.exp(-8 * dt);
    const dPhase = Math.atan2(Math.sin(state.flapPhase), Math.cos(state.flapPhase));
    state.flapPhase -= dPhase * (1 - Math.exp(-6 * dt));

    // Take off again with a vigorous flap launch!
    const wantsTakeoff =
      Boolean(input.boost) || Boolean(input.takeoff) || (!braking && rawSteerY > 0.35 && state.phaseTime > 0.25);
    if (wantsTakeoff) {
      state.phase = 'takeoff';
      state.phaseTime = 0;
      state.pitchDeg = 16;
      state.speed = Math.max(10, BIRD_BASE_SPEED * speedMult * 0.55);
      state.flapAmp = 1.0;
      state.flapPhase = 0.2;
    }
    return state;
  }

  // ── 2. TAKEOFF LAUNCH PHASE ───────────────────────────────────────────────
  if (state.phase === 'takeoff') {
    const yawRate = rawSteerX * 38;
    state.bankDeg += (rawSteerX * 22 - state.bankDeg) * (1 - Math.exp(-5 * dt));
    state.yawDeg = wrapAngle360(state.yawDeg + yawRate * dt);
    state.pitchDeg += (19 - state.pitchDeg) * (1 - Math.exp(-4.5 * dt));
    const targetTakeoffSpd = BIRD_BASE_SPEED * speedMult * (input.boost ? 1.45 : 1.0);
    state.speed += (targetTakeoffSpd - state.speed) * (1 - Math.exp(-3.2 * dt));
    state.boostBlend += ((input.boost ? 1 : 0.45) - state.boostBlend) * (1 - Math.exp(-5 * dt));

    const prevX = state.x;
    const prevY = state.y;
    const prevZ = state.z;
    const fwd = viewForward(state.yawDeg, state.pitchDeg);
    const minX = bounds[0] + BIRD_BOUNDS_MARGIN;
    const maxX = bounds[2] - BIRD_BOUNDS_MARGIN;
    const minZ = bounds[1] + BIRD_BOUNDS_MARGIN;
    const maxZ = bounds[3] - BIRD_BOUNDS_MARGIN;
    state.x = clamp(state.x + fwd.x * state.speed * dt, minX, maxX);
    state.z = clamp(state.z + fwd.z * state.speed * dt, minZ, maxZ);
    const launchLift = 7.5 + Math.max(0, Math.sin(state.flapPhase)) * 3.5;
    state.y = Math.min(BIRD_CEILING, state.y + (fwd.y * state.speed + launchLift) * dt);
    const nextFloor = surfaceHeight(state.x, state.z);
    state.y = Math.max(nextFloor + EAGLE_PERCH_HEIGHT, state.y);

    state.vx = (state.x - prevX) / dt;
    state.vy = (state.y - prevY) / dt;
    state.vz = (state.z - prevZ) / dt;

    state.perchBlend *= Math.exp(-10 * dt);
    if (state.perchBlend < 0.01) state.perchBlend = 0;
    state.flapAmp += (1 - state.flapAmp) * (1 - Math.exp(-9 * dt));
    state.flapPhase = (state.flapPhase + 4.4 * Math.PI * 2 * dt) % (Math.PI * 2);
    state.spreadBrake += (0.55 - state.spreadBrake) * (1 - Math.exp(-5 * dt));
    state.tailFan += (0.78 - state.tailFan) * (1 - Math.exp(-5 * dt));
    state.wingLoad += (0.72 - state.wingLoad) * (1 - Math.exp(-6 * dt));
    state.diveTuck *= Math.exp(-8 * dt);

    const agl = state.y - nextFloor;
    if (agl >= BIRD_MIN_CLEARANCE + 4 && state.phaseTime >= 0.75) {
      state.phase = 'flying';
      state.phaseTime = 0;
    }
    return state;
  }

  // ── 3. AIRBORNE SOARING & LANDING FLARE ───────────────────────────────────
  state.perchBlend *= Math.exp(-8 * dt);
  if (state.perchBlend < 0.005) state.perchBlend = 0;

  const floorHere = surfaceHeight(state.x, state.z);
  const aglHere = state.y - floorHere;

  // Decide whether to enter or sustain landing flare:
  // Triggered explicitly by holding Brake/Land near the ground/rooftops/trees, OR by flying
  // gently slow (speed slider <= 0.75x or speed < 17 m/s) while descending softly without boost.
  const canApproachLand =
    !input.boost &&
    (braking
      ? aglHere < 48
      : speedMult <= 0.75 && state.speed < 17.5 && aglHere < 18 && rawSteerY >= -0.2);

  if (state.phase === 'flaring') {
    if (input.boost || aglHere > 54 || (!braking && rawSteerY > 0.55 && aglHere > 8)) {
      state.phase = 'flying';
      state.phaseTime = 0;
    }
  } else if (canApproachLand) {
    state.phase = 'flaring';
    state.phaseTime = 0;
  }

  const isFlaring = state.phase === 'flaring';

  // 1. Bounds turn-back blends smoothly over user steering near map boundaries.
  const turnBack = computeBoundsTurnBack(state.x, state.z, state.yawDeg, bounds);
  const effectiveSteerX =
    turnBack.weight > 0.01
      ? rawSteerX * (1 - turnBack.weight) + turnBack.steer * turnBack.weight
      : rawSteerX;

  // 2. Bank angle with gentle auto-levelling when idle, driving coordinated yaw rate.
  const maxBank = isFlaring ? 24 : BIRD_BANK_MAX_DEG;
  if (Math.abs(effectiveSteerX) > 0.01) {
    const targetBank = clamp(effectiveSteerX, -1, 1) * maxBank;
    const bankAlpha = 1 - Math.exp(-6.5 * dt);
    state.bankDeg += (targetBank - state.bankDeg) * bankAlpha;
  } else {
    state.bankDeg *= Math.exp(-(isFlaring ? 5.2 : 3.2) * dt);
    if (Math.abs(state.bankDeg) < 0.02) state.bankDeg = 0;
  }
  state.bankDeg = clamp(state.bankDeg, -BIRD_BANK_MAX_DEG, BIRD_BANK_MAX_DEG);

  const yawRate = computeEagleYawRateDeg(state.bankDeg);
  state.yawDeg = wrapAngle360(state.yawDeg + yawRate * dt);

  // 3. Pitch angle with limits (+-35 deg), steep-bank nose-down tendency, and flare pitch-up.
  const bankAbs = Math.abs(state.bankDeg);
  // Steep banks gently drop the nose slightly (~-2.4° at full bank) unless the player holds pitch input.
  const steepBankNoseBias = !isFlaring && Math.abs(rawSteerY) < 0.05 ? -smooth01(bankAbs, 20, 45) * 2.4 : 0;
  if (isFlaring) {
    const flarePitch = 8 + (1 - smooth01(aglHere, 1, 14)) * 10 + rawSteerY * 8;
    state.pitchDeg += (clamp(flarePitch, -6, 22) - state.pitchDeg) * (1 - Math.exp(-4.2 * dt));
  } else if (Math.abs(rawSteerY) > 0.01) {
    const targetPitch = clamp(rawSteerY, -1, 1) * BIRD_PITCH_MAX_DEG;
    const pitchAlpha = 1 - Math.exp(-3.8 * dt);
    state.pitchDeg += (targetPitch - state.pitchDeg) * pitchAlpha;
  } else {
    state.pitchDeg += (steepBankNoseBias - state.pitchDeg) * (1 - Math.exp(-1.8 * dt));
    if (Math.abs(state.pitchDeg) < 0.02 && Math.abs(steepBankNoseBias) < 0.01) state.pitchDeg = 0;
  }

  // Softly level pitch near the altitude ceiling so we glide under EXPLORE_CEILING smoothly.
  const ceilingHeadroom = BIRD_CEILING - state.y;
  if (ceilingHeadroom < 140 && state.pitchDeg > 0) {
    const maxClimbNearCeiling = BIRD_PITCH_MAX_DEG * smooth01(ceilingHeadroom, 0, 140);
    state.pitchDeg = Math.min(state.pitchDeg, maxClimbNearCeiling);
  }

  // 4. Anticipatory terrain/building clearance (strict >= 12 m while flying; smooth obstacle step-up while flaring).
  const yawRad = state.yawDeg * RAD;
  const sinY = Math.sin(yawRad);
  const cosY = Math.cos(yawRad);
  let softLiftVy = 0;
  if (!isFlaring) {
    const look1 = Math.max(24, state.speed * 0.75);
    const look2 = Math.max(58, state.speed * 1.65);
    const floorAhead1 = surfaceHeight(state.x + sinY * look1, state.z - cosY * look1);
    const floorAhead2 = surfaceHeight(state.x + sinY * look2, state.z - cosY * look2);
    const anticipatedSurface = Math.max(floorHere, floorAhead1 - 3, floorAhead2 - 12);
    const safeTargetY = anticipatedSurface + BIRD_MIN_CLEARANCE;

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
  } else {
    // While flaring to land, check immediately ahead so we hop cleanly onto a rooftop instead of clipping its side wall.
    const aheadWall = surfaceHeight(state.x + sinY * 10, state.z - cosY * 10);
    if (aheadWall > state.y + 1.5) {
      softLiftVy = clamp((aheadWall + 2.5 - state.y) * 3.5, 4, 18);
    }
  }
  state.pitchDeg = clamp(state.pitchDeg, BIRD_PITCH_MIN_DEG, BIRD_PITCH_MAX_DEG);

  // 5. Speed, dive-swoop energy exchange, braking airspeed bleed, boost smoothing, and cloud tailwind.
  const boostTarget = input.boost ? 1 : 0;
  const boostRate = input.boost ? 6.5 : 4.2;
  state.boostBlend += (boostTarget - state.boostBlend) * (1 - Math.exp(-boostRate * dt));
  if (state.boostBlend < 0.001) state.boostBlend = 0;
  if (state.boostBlend > 0.999) state.boostBlend = 1;

  const sinPitch = Math.sin(state.pitchDeg * RAD);
  const maxSwoop = 12 * clamp(speedMult, 0.7, 1.8);
  let swoopLiftVy = 0;
  if (isFlaring || braking) {
    state.swoopSpeed *= Math.exp(-3.4 * dt);
    if (state.swoopSpeed < 0.02) state.swoopSpeed = 0;
  } else if (state.pitchDeg < -2) {
    // Diving builds stored kinetic energy smoothly.
    const diveGain = -sinPitch * (12 + 0.18 * state.speed);
    state.swoopSpeed = clamp(state.swoopSpeed + diveGain * dt, 0, maxSwoop);
  } else if (state.pitchDeg > 2) {
    // Pulling up trades stored dive momentum into extra climb lift.
    if (state.swoopSpeed > 0.01) {
      swoopLiftVy = state.swoopSpeed * sinPitch * 0.9;
      state.swoopSpeed *= Math.exp(-(1.2 + 2.0 * sinPitch) * dt);
      if (state.swoopSpeed < 0.02) state.swoopSpeed = 0;
    }
  } else if (state.swoopSpeed > 0) {
    // Level glide carries dive momentum smoothly across the valley before settling.
    state.swoopSpeed *= Math.exp(-0.58 * dt);
    if (state.swoopSpeed < 0.02) state.swoopSpeed = 0;
  }

  const cloudRush = clamp(Number.isFinite(input.cloudRush) ? (input.cloudRush ?? 0) : 0, 0, 1);
  const pitchSpeedFactor = 1 - sinPitch * 0.16;
  const brakeSpeedFactor = isFlaring
    ? clamp(0.28 + 0.22 * smooth01(aglHere, 1.5, 22), 0.26, 0.52)
    : braking
      ? 0.55
      : 1.0;
  const baseTargetSpeed =
    BIRD_BASE_SPEED *
    speedMult *
    (1 + (BIRD_BOOST_MULT - 1) * state.boostBlend) *
    pitchSpeedFactor *
    brakeSpeedFactor;
  const targetSpeed = (baseTargetSpeed + state.swoopSpeed) * (1 + 0.08 * cloudRush);
  state.speed += (targetSpeed - state.speed) * (1 - Math.exp(-(isFlaring ? 3.8 : 5.5) * dt));

  // 6. Soaring vertical physics: gentle glide sink offset by ridge/thermal lift & climbing wingbeats.
  const ridgeHeight = terrainHeight ?? surfaceHeight;
  const thermalLift = isFlaring
    ? 0
    : computeEagleThermalLift(
        state.x,
        state.y,
        state.z,
        state.bankDeg,
        ridgeHeight,
        terrainHeight ? undefined : floorHere,
      );
  state.thermalLift += (thermalLift - state.thermalLift) * (1 - Math.exp(-3.0 * dt));

  let soaringVy = 0;
  if (isFlaring) {
    // Controlled flare descent slowing gently right before touching the perch.
    const desiredSink = -(1.4 + 2.8 * smooth01(aglHere, 2.0, 22));
    soaringVy = desiredSink - Math.sin(state.pitchDeg * RAD) * state.speed;
  } else {
    const glideFactor = (1 - state.boostBlend) * (1 - smooth01(state.pitchDeg, 2.5, 12));
    const lowFade = smooth01(aglHere, BIRD_MIN_CLEARANCE + 4, BIRD_MIN_CLEARANCE + 28);
    const bankLoss = 1 - Math.cos(state.bankDeg * RAD);
    const glideSink = (0.72 + bankLoss * 2.2 + (braking ? 1.8 : 0)) * glideFactor * lowFade;
    soaringVy = state.thermalLift - glideSink;
  }

  // 7. Integrate position and enforce clearance / touchdown / ceiling / bounds invariants.
  const fwd = viewForward(state.yawDeg, state.pitchDeg);
  const vx = fwd.x * state.speed;
  const vy = fwd.y * state.speed + softLiftVy + swoopLiftVy + soaringVy;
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
  if (isFlaring) {
    const perchY = nextFloor + EAGLE_PERCH_HEIGHT;
    if (state.y <= perchY + 0.18 && softLiftVy < 1) {
      // Touchdown! Land smoothly and stand perched.
      state.y = perchY;
      state.phase = 'landed';
      state.phaseTime = 0;
      state.speed = 0;
      state.vx = 0;
      state.vy = 0;
      state.vz = 0;
      state.bankDeg = 0;
      state.pitchDeg = 0;
      return state;
    }
    if (state.y < perchY) state.y = perchY;
  } else {
    const minY = nextFloor + BIRD_MIN_CLEARANCE;
    if (state.y < minY) {
      state.y = minY;
      if (state.pitchDeg < 2) state.pitchDeg = 2;
    }
  }
  if (state.y > BIRD_CEILING) {
    state.y = BIRD_CEILING;
    if (state.pitchDeg > 0) state.pitchDeg = 0;
  }

  state.vx = (state.x - prevX) / dt;
  state.vy = (state.y - prevY) / dt;
  state.vz = (state.z - prevZ) / dt;

  // 8. Wing flapping & reactive aerodynamic plumage posture.
  const climbEffort = isFlaring ? 0 : smooth01(state.pitchDeg, 2.5, 24);
  const rawDiveTuck = isFlaring ? 0 : smooth01(-state.pitchDeg, 4, 22);
  const flareBeat = isFlaring ? (1 - smooth01(aglHere, 1.5, 9.5)) * 0.72 : 0;
  const targetAmp = clamp(
    Math.max(climbEffort * 0.92, state.boostBlend, flareBeat) * (1 - rawDiveTuck * 0.7),
    0,
    1,
  );
  const ampRate = targetAmp > state.flapAmp ? 5.5 : 3.2;
  state.flapAmp += (targetAmp - state.flapAmp) * (1 - Math.exp(-ampRate * dt));
  if (state.flapAmp < 0.004 && targetAmp === 0) state.flapAmp = 0;

  if (state.flapAmp > 0.01) {
    const flapHz = 2.4 + 2.2 * Math.max(climbEffort, state.boostBlend, flareBeat);
    state.flapPhase = (state.flapPhase + flapHz * Math.PI * 2 * dt) % (Math.PI * 2);
  } else {
    // Settle phase smoothly toward 0 so wings hold a calm majestic soaring dihedral.
    const dPhase = Math.atan2(Math.sin(state.flapPhase), Math.cos(state.flapPhase));
    state.flapPhase -= dPhase * (1 - Math.exp(-6 * dt));
  }

  // Smooth aerodynamic posture telemetry for the eagle rig:
  // - diveTuck: high-speed stoop sweeps wings back and narrows tail
  // - spreadBrake: slowing/flaring spreads wings wide & splays slotted primaries
  // - tailFan & tailPitch: broad fanned tail in turns/thermals/flare, narrow in dives
  // - wingLoad: upward wingtip flex in turns, thermals, and pull-ups
  const targetDiveTuck = clamp(rawDiveTuck + smooth01(state.speed, 44, 72) * 0.35 * (1 - (isFlaring ? 1 : 0)), 0, 1);
  const targetSpread = clamp(
    (isFlaring ? 0.85 : 0) + (braking ? 0.65 : 0) + (1 - smooth01(state.speed, 11, 20)) * 0.5,
    0,
    1,
  );
  const targetTailFan = clamp(
    0.26 + targetSpread * 0.74 + smooth01(bankAbs, 10, 40) * 0.42 + smooth01(state.thermalLift, 0.3, 2.0) * 0.25 - targetDiveTuck * 0.24,
    0.05,
    1,
  );
  const targetTailPitch = clamp(-targetSpread * 0.85 + rawDiveTuck * 0.15, -1, 0.3);
  const targetWingLoad = clamp(
    0.18 + smooth01(bankAbs, 8, 42) * 0.5 + smooth01(state.thermalLift, 0.2, 2.2) * 0.35 + targetSpread * 0.3 - targetDiveTuck * 0.16,
    0,
    1,
  );

  const poseAlpha = 1 - Math.exp(-5.8 * dt);
  state.diveTuck += (targetDiveTuck - state.diveTuck) * poseAlpha;
  state.spreadBrake += (targetSpread - state.spreadBrake) * poseAlpha;
  state.tailFan += (targetTailFan - state.tailFan) * poseAlpha;
  state.tailPitch += (targetTailPitch - state.tailPitch) * poseAlpha;
  state.wingLoad += (targetWingLoad - state.wingLoad) * poseAlpha;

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

/** Compute desired chase-camera anchor behind and slightly above the eagle using angular coordinates. */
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
  const perch = clamp(bird.perchBlend ?? 0, 0, 1);
  const chaseHeight = BIRD_CHASE_HEIGHT + (EAGLE_PERCH_CHASE_HEIGHT - BIRD_CHASE_HEIGHT) * perch;
  const minCamClear = 5 - 3.6 * perch;
  const fwd = viewForward(camYawDeg, camPitchDeg);
  const rawX = bird.x - fwd.x * chaseDist;
  const rawZ = bird.z - fwd.z * chaseDist;
  const floorCam = surfaceHeight(rawX, rawZ);
  const rawY = Math.max(floorCam + minCamClear, bird.y - fwd.y * chaseDist + chaseHeight);

  const lookYaw = wrapAngle360(camYawDeg + wrapAngle180(bird.yawDeg - camYawDeg) * 0.65);
  // Climbing never tilts the view past ~10° up, so the horizon (not only sky) stays in frame.
  const lookPitch = Math.min(BIRD_CHASE_MAX_LOOK_UP_DEG, camPitchDeg + (bird.pitchDeg - camPitchDeg) * 0.5);
  const lookFwd = viewForward(lookYaw, lookPitch);
  const lookAhead = BIRD_CHASE_LOOK_AHEAD * (1 - 0.45 * perch);
  return {
    posX: rawX,
    posY: rawY,
    posZ: rawZ,
    lookX: bird.x + lookFwd.x * lookAhead,
    lookY: bird.y + lookFwd.y * lookAhead + 0.45,
    lookZ: bird.z + lookFwd.z * lookAhead,
    // Keep horizon calm with a subtle 10% sympathetic bank lean.
    rollDeg: bird.bankDeg * 0.10 * (1 - perch),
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

/** Low-altitude rush factor in [0, 1] when skimming close over the city or river at speed. */
export function computeLowAltitudeRush(agl: number, speed: number): number {
  if (!Number.isFinite(agl) || !Number.isFinite(speed)) return 0;
  const altFactor = 1 - smooth01(agl, 18, 78);
  const speedFactor = smooth01(speed, 14, 48);
  return clamp(altFactor * speedFactor, 0, 1);
}

/**
 * Eased dynamic FOV offset (degrees) driven by airspeed, boost, low-altitude rush, and cloud fly-through.
 * Equals BIRD_BOOST_FOV_DEG (8 deg) at standard 1x level boost above 80 m AGL and saturates smoothly.
 */
export function computeBirdFovOffset(params: {
  speed: number;
  boostBlend: number;
  agl: number;
  cloudRush?: number;
}): number {
  const speed = Number.isFinite(params.speed) ? Math.max(0, params.speed) : BIRD_BASE_SPEED;
  const boost = clamp(Number.isFinite(params.boostBlend) ? params.boostBlend : 0, 0, 1);
  const agl = Number.isFinite(params.agl) ? Math.max(0, params.agl) : 120;
  const cloudRush = clamp(Number.isFinite(params.cloudRush) ? (params.cloudRush ?? 0) : 0, 0, 1);

  const speedSpan = BIRD_BASE_SPEED * (BIRD_BOOST_MULT - 1);
  const speedRatio = Math.max(0, (speed - BIRD_BASE_SPEED) / speedSpan);
  const baseBoost = BIRD_BOOST_FOV_DEG * (0.45 * boost + 0.55 * Math.min(1, speedRatio));
  const hyperSpeed = 4.5 * (1 - Math.exp(-Math.max(0, speedRatio - 1) * 0.75));
  const lowAlt = 3.2 * computeLowAltitudeRush(agl, speed);
  const cloud = 2.0 * cloudRush;
  return clamp(baseBoost + hyperSpeed + lowAlt + cloud, 0, BIRD_MAX_FOV_OFFSET_DEG);
}

/** Target camera roll angle (degrees) proportional to turn rate and gently scaled by speed. */
export function computeBirdBankRollDeg(turnRateDegPerSec: number, speed: number): number {
  if (!Number.isFinite(turnRateDegPerSec)) return 0;
  const normTurn = clamp(turnRateDegPerSec / BIRD_YAW_RATE_DEG, -1, 1);
  const speedScale = 0.86 + 0.30 * smooth01(Number.isFinite(speed) ? speed : BIRD_BASE_SPEED, 18, 95);
  return clamp(normTurn * BIRD_CAM_BANK_MAX_DEG * speedScale, -BIRD_CAM_BANK_MAX_DEG * 1.15, BIRD_CAM_BANK_MAX_DEG * 1.15);
}

/** Smoothly lag camera roll behind turn rate with a critically damped spring (zero under reduced motion). */
export function stepBirdBankRoll(
  currentRollDeg: number,
  rollVel: number,
  turnRateDegPerSec: number,
  speed: number,
  dtSec: number,
  reducedMotion = false,
): { rollDeg: number; rollVel: number } {
  if (reducedMotion) return { rollDeg: 0, rollVel: 0 };
  const targetRoll = computeBirdBankRollDeg(turnRateDegPerSec, speed);
  const s = stepCriticallyDampedSpring(currentRollDeg, rollVel, targetRoll, 0, 3.6, dtSec);
  return { rollDeg: s.value, rollVel: s.velocity };
}

/** Screen-edge wind streak opacity in [0, 1]; strictly 0 below the speed threshold. */
export function computeWindStreakIntensity(params: {
  speed: number;
  boostBlend: number;
  agl: number;
  cloudRush?: number;
}): number {
  const speed = Number.isFinite(params.speed) ? Math.max(0, params.speed) : 0;
  const boost = clamp(Number.isFinite(params.boostBlend) ? params.boostBlend : 0, 0, 1);
  const agl = Number.isFinite(params.agl) ? Math.max(0, params.agl) : 120;
  const cloudRush = clamp(Number.isFinite(params.cloudRush) ? (params.cloudRush ?? 0) : 0, 0, 1);

  const lowAlt = computeLowAltitudeRush(agl, speed);
  const threshold = 34 - 11 * lowAlt;
  const speedPart = smooth01(speed, threshold, threshold + 54);
  const boostLift = boost * smooth01(speed, 26, 48) * 0.32;
  const lowAltLift = lowAlt * smooth01(speed, 22, 46) * 0.38;
  const cloudLift = cloudRush * 0.25;
  return clamp(speedPart * 0.72 + boostLift + lowAltLift + cloudLift, 0, 1);
}

/** Wingtip vapour ribbon opacity in [0, 1] during hard turns, boost, or high-speed swoops. */
export function computeWingtipTrailIntensity(params: {
  bankDeg: number;
  boostBlend: number;
  speed: number;
}): number {
  const absBank = Math.abs(Number.isFinite(params.bankDeg) ? params.bankDeg : 0);
  const boost = clamp(Number.isFinite(params.boostBlend) ? params.boostBlend : 0, 0, 1);
  const speed = Number.isFinite(params.speed) ? Math.max(0, params.speed) : 0;

  const turnPart = smooth01(absBank, 16, 40) * smooth01(speed, 16, 36);
  const boostPart = smooth01(boost, 0.14, 0.85) * 0.85;
  const fastPart = smooth01(speed, 44, 88) * 0.55;
  return clamp(Math.max(turnPart, boostPart, fastPart), 0, 1);
}

/** Step the critically damped angular chase camera behind the eagle (including smooth flare/perch framing). */
export function stepBirdChaseCamera(
  cam: BirdChaseCameraState,
  bird: BirdFlightState,
  dtSec: number,
  surfaceHeight: (x: number, z: number) => number,
  reducedMotion: boolean,
  cloudRush = 0,
): BirdChaseCameraState {
  const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
  if (dt <= 0) return cam;

  const prevX = cam.x;
  const prevY = cam.y;
  const prevZ = cam.z;
  const perch = clamp(bird.perchBlend ?? 0, 0, 1);
  const flaring = bird.phase === 'flaring' ? 1 : 0;

  // Angular critically damped springs keep the eagle framed smoothly across turns, flare, and perch.
  const birdYawRate = computeEagleYawRateDeg(bird.bankDeg);
  const yawDiff = wrapAngle180(cam.camYawDeg - bird.yawDeg);
  const syaw = stepCriticallyDampedSpring(yawDiff, cam.camYawVel, 0, -birdYawRate * 0.45, perch > 0.5 ? 4.8 : 7.2, dt);
  cam.camYawDeg = wrapAngle360(bird.yawDeg + syaw.value);
  cam.camYawVel = syaw.velocity;

  const targetPitch = perch > 0.5 ? -8 : chaseCamPitch(bird.pitchDeg);
  const spitch = stepCriticallyDampedSpring(cam.camPitchDeg, cam.camPitchVel, targetPitch, 0, 6.2, dt);
  cam.camPitchDeg = clamp(spitch.value, -45, 45);
  cam.camPitchVel = spitch.velocity;

  const baseDist =
    BIRD_CHASE_DIST * (1 - perch) +
    EAGLE_PERCH_CHASE_DIST * perch -
    flaring * 2.4;
  const targetDist = baseDist + (reducedMotion ? 0 : bird.boostBlend * 1.5);
  const sdist = stepCriticallyDampedSpring(cam.chaseDist, cam.chaseDistVel, targetDist, 0, 4.8, dt);
  cam.chaseDist = clamp(sdist.value, 4.5, 16);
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
  const minCamFloor = 5 - 3.6 * perch;
  cam.y = Math.max(surfaceHeight(cam.x, cam.z) + minCamFloor, target.posY + cam.entryOy);

  cam.lookX = target.lookX + cam.entryLookOx;
  cam.lookY = target.lookY + cam.entryLookOy;
  cam.lookZ = target.lookZ + cam.entryLookOz;

  cam.vx = (cam.x - prevX) / dt;
  cam.vy = (cam.y - prevY) / dt;
  cam.vz = (cam.z - prevZ) / dt;

  const agl = Math.max(0, bird.y - surfaceHeight(bird.x, bird.z));
  const targetFovOffset =
    reducedMotion || bird.phase === 'landed'
      ? 0
      : computeBirdFovOffset({ speed: bird.speed, boostBlend: bird.boostBlend, agl, cloudRush });
  const sf = stepCriticallyDampedSpring(cam.fovOffset, cam.fovVel, targetFovOffset, 0, 5.8, dt);
  cam.fovOffset = reducedMotion ? 0 : sf.value;
  cam.fovVel = reducedMotion ? 0 : sf.velocity;

  const sr = stepBirdBankRoll(cam.rollDeg, cam.rollVel, birdYawRate * (1 - perch), bird.speed, dt, reducedMotion);
  cam.rollDeg = sr.rollDeg;
  cam.rollVel = sr.rollVel;

  return cam;
}
