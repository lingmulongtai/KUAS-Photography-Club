import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { BuildingColliderQuery } from './building-collider.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import type { Box } from './geo.ts';
import type { AutopilotStepResult } from './road-navigation.ts';

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

export type DriveCameraMode = 'chase' | 'hood';
export type DriveVehicleStyle = 'car' | 'bike';

export interface DriveCarState {
  x: number;
  y: number;
  z: number;
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  /** Signed forward ground speed (m/s; positive forward, negative reverse). */
  speed: number;
  vx: number;
  vz: number;
  /** Front wheel steering angle in radians (positive = turning right). */
  steerAngleRad: number;
  /** Cumulative wheel spin angle in radians. */
  wheelSpinRad: number;
  braking: boolean;
  reversing: boolean;
  cruiseOn: boolean;
  /** True when lane-following signal-obeying Kyoto Auto-Drive is active. */
  autopilotOn: boolean;
  /** True when Auto-Drive is currently waiting cleanly at a red traffic signal. */
  atRedLight: boolean;
  /** Active vehicle chassis: 'car' (KPC Field SUV) or 'bike' (Street-Bike with handlebar cockpit). */
  vehicleStyle: DriveVehicleStyle;
  /** Dynamic cornering lean angle in degrees (positive = leaning right; up to ±16° on bike). */
  leanDeg: number;
  /** Cumulative wheel/asphalt cadence phase for subtle 1st-person rider motion. */
  cadencePhase: number;
  /** Decaying bell/horn animation timer (0..1) when rider rings the handlebar bell. */
  bellRingAnim: number;
  /** User headlight override: null = auto (turns on at dusk/night), true/false = manual. */
  headlightsManual: boolean | null;
  /** Effective headlight lit state for HUD & beams. */
  headlightsLit: boolean;
  turnSignal: -1 | 0 | 1;
  cameraMode: DriveCameraMode;
  /** Shaped steering input [-1..1] for progressive tap vs hold feel. */
  steerInputSmoothed: number;
  /** Rigid-body angular yaw deflection velocity (deg/s) from corner collisions. */
  yawRateDeg: number;
  /** Brake-to-reverse dwell timer (s) preventing accidental reverse when tapping S to slow down. */
  reverseDwellSec: number;
  /** Spring-damper suspension pitch offset (deg; + squat on accel, - dive on brake/front hit). */
  suspPitchDeg: number;
  suspPitchVel: number;
  /** Spring-damper suspension body roll offset (deg; cornering roll & side impacts). */
  suspRollDeg: number;
  suspRollVel: number;
  /** Spring-damper vertical bounce offset (m; curb hops & impact shudder). */
  suspBounceM: number;
  suspBounceVel: number;
  /** Decaying impact energy (0..1) driving camera shake & feedback. */
  impactIntensity: number;
  /** Internal cooldown clock (s) throttling consecutive impact sounds during wall scrapes. */
  impactSoundCooldownSec: number;
  /** Previous frame ground elevation (m) for curb/bump detection. */
  prevGroundY: number;
}

export interface DriveEnvironmentQuery {
  /** True when (x, z) is open water (river, lake, bay) NOT covered by a bridge deck. */
  isWater?: (x: number, z: number) => boolean;
  /** Active surface rain wetness (0..1) reducing lateral tire grip gently. */
  wetness?: number;
  /** Active winter snow cover (0..1) reducing lateral tire grip gently. */
  snow?: number;
  /** Optional collision callback for audio / haptics (`intensity` in 0..1). */
  onImpact?: (intensity: number, kind: 'wall' | 'curb' | 'water') => void;
}

export interface DriveInput {
  /** +1 throttle (W / Up), -1 brake/reverse (S / Down). */
  throttle: number;
  /** +1 steer right (D / Right), -1 steer left (A / Left). */
  steer: number;
  /** Boost / highway sprint (Shift / Boost button). */
  boost: boolean;
  /** Handbrake / quick stop (B / Brake button). */
  brake: boolean;
  /** Speed slider multiplier [0.5..3.0]. */
  speedMult?: number;
  /** Active scene night/city factor (0..1) for automatic headlights. */
  cityNight?: number;
}

export interface DriveChaseCamera {
  x: number;
  y: number;
  z: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  vx: number;
  vy: number;
  vz: number;
  fovOffset: number;
  /** Dynamic 1st-person bike lean camera bank roll in degrees (0 for car or reducedMotion). */
  rollDeg: number;
  orbitYawDeg: number;
  orbitPitchDeg: number;
  orbitDistScale: number;
  orbitReturning: boolean;
  /** Seconds elapsed since user last orbited the camera (drives gentle auto-recenter when driving). */
  orbitIdleSec: number;
  /** Smoothed corner look-ahead yaw offset (deg) into active turns. */
  lookAheadYawDeg: number;
  /** Internal harmonic phase for damped collision impact camera shake. */
  shakePhase: number;
  lastCameraMode: DriveCameraMode;
  lastVehicleStyle: DriveVehicleStyle;
}

export interface DriveCarRig {
  readonly group: THREE.Group;
  setVisible(visible: boolean): void;
  update(state: DriveCarState, dt: number, reducedMotion: boolean, scaleX?: number, scaleZ?: number): void;
  dispose(): void;
}

const WHEELBASE_M = 2.65;
const BIKE_WHEELBASE_M = 1.48;
const WHEEL_RADIUS_M = 0.34;
const BIKE_WHEEL_RADIUS_M = 0.33;
const CAR_COLLIDER_RADIUS_M = 0.94;
const CAR_CENTER_RADIUS_M = 0.96;
const CAR_HULL_LEVER_M = 1.34;
const BIKE_COLLIDER_RADIUS_M = 0.48;
const BIKE_HULL_LEVER_M = 0.58;
const MAX_STEER_RAD = 34 * RAD;
const CHASE_BACK_M = 7.35;
const BIKE_CHASE_BACK_M = 4.75;
const CHASE_HEIGHT_M = 2.65;
const SHADOW_LAYER = 1;
const REVERSE_DWELL_THRESHOLD_S = 0.20;
const STEEP_CLIFF_GRAD = 0.62; // ~32 deg slope barrier

const scratchProbe = { x: 0, y: 0, z: 0 };
const scratchFrom = { x: 0, y: 0, z: 0 };
const scratchTo = { x: 0, y: 0, z: 0 };
const scratchCamPos = { x: 0, y: 0, z: 0 };
const CAR_HULL_PROBES = [
  { lever: CAR_HULL_LEVER_M, radius: CAR_COLLIDER_RADIUS_M, yOff: 0.88 },
  { lever: 0, radius: CAR_CENTER_RADIUS_M, yOff: 1.02 },
  { lever: -CAR_HULL_LEVER_M, radius: CAR_COLLIDER_RADIUS_M, yOff: 0.88 },
] as const;
const BIKE_HULL_PROBES = [
  { lever: BIKE_HULL_LEVER_M, radius: BIKE_COLLIDER_RADIUS_M, yOff: 0.78 },
  { lever: -BIKE_HULL_LEVER_M, radius: BIKE_COLLIDER_RADIUS_M, yOff: 0.78 },
] as const;

function safeGround(groundAt: (x: number, z: number) => number, x: number, z: number): number {
  const g = groundAt(x, z);
  return Number.isFinite(g) ? g : 0;
}

function measureRoadSightline(
  x: number,
  y: number,
  z: number,
  yawDeg: number,
  collider: BuildingColliderQuery,
  probeDistM = 20,
  scaleX = 1,
  scaleZ = 1,
): number {
  const invSx = 1 / Math.max(0.25, scaleX);
  const invSz = 1 / Math.max(0.25, scaleZ);
  const rad = yawDeg * RAD;
  const hit = collider.raycastSpringArm(
    { x, y: y + 1.1, z },
    { x: x + Math.sin(rad) * probeDistM * invSx, y: y + 1.1, z: z - Math.cos(rad) * probeDistM * invSz },
    0.75,
  );
  return hit.hit ? hit.t * probeDistM : probeDistM;
}

/**
 * Place the KPC Field Car cleanly on an open road or plaza outside building footprints,
 * preferring a wide forward sightline along the street corridor.
 */
export function findClearDriveSpot(
  x: number,
  z: number,
  yawDeg: number,
  groundAt: (x: number, z: number) => number,
  collider?: BuildingColliderQuery,
  scaleX = 1,
  scaleZ = 1,
  isWater?: (x: number, z: number) => boolean,
): { x: number; y: number; z: number; yawDeg: number } {
  const invSx = 1 / Math.max(0.25, scaleX);
  const invSz = 1 / Math.max(0.25, scaleZ);
  const normYaw = ((yawDeg % 360) + 360) % 360;
  const y0 = safeGround(groundAt, x, z);
  if (!collider && !isWater) return { x, y: y0, z, yawDeg: normYaw };

  const hullClearAt = (cx: number, cy: number, cz: number, testYawDeg: number): boolean => {
    if (isWater?.(cx, cz)) return false;
    const rad = testYawDeg * RAD;
    const fx = Math.sin(rad);
    const fz = -Math.cos(rad);
    if (isWater) {
      if (isWater(cx + fx * CAR_HULL_LEVER_M * invSx, cz + fz * CAR_HULL_LEVER_M * invSz)) return false;
      if (isWater(cx - fx * CAR_HULL_LEVER_M * invSx, cz - fz * CAR_HULL_LEVER_M * invSz)) return false;
    }
    if (!collider) return true;
    for (let i = 0; i < CAR_HULL_PROBES.length; i++) {
      const p = CAR_HULL_PROBES[i];
      if (
        collider.resolveSphere(
          { x: cx + fx * p.lever * invSx, y: cy + p.yOff, z: cz + fz * p.lever * invSz },
          p.radius + 0.18,
          { verticalRadius: 0.85 },
        ).hit
      ) {
        return false;
      }
    }
    if (collider.resolveSphere({ x: cx, y: cy + 2.05, z: cz }, 1.15).hit) return false;
    return true;
  };

  const radii = [0, 5, 10, 16, 24, 34, 46, 62, 82];
  let best: { x: number; y: number; z: number; yawDeg: number; score: number } | null = null;

  for (let rIdx = 0; rIdx < radii.length; rIdx++) {
    const r = radii[rIdx];
    const dirs = r === 0 ? 1 : 12;
    for (let k = 0; k < dirs; k++) {
      const ang = (k * Math.PI * 2) / dirs;
      const cx = x + Math.sin(ang) * r * invSx;
      const cz = z - Math.cos(ang) * r * invSz;
      const cy = safeGround(groundAt, cx, cz);
      if (isWater?.(cx, cz)) continue;
      // Reject sheer cliffs when searching for a driveable street spawn
      const gx = (safeGround(groundAt, cx + 2.0 * invSx, cz) - safeGround(groundAt, cx - 2.0 * invSx, cz)) * 0.25;
      const gz = (safeGround(groundAt, cx, cz + 2.0 * invSz) - safeGround(groundAt, cx, cz - 2.0 * invSz)) * 0.25;
      const slopeGrad = Math.hypot(gx, gz);
      if (slopeGrad > 0.50 && r < 62) continue;

      let chosenYaw = normYaw;
      if (!hullClearAt(cx, cy, cz, chosenYaw)) {
        // Try rotating yaw to fit cleanly inside narrow alleys before discarding this spot
        let foundYaw = false;
        for (let d = 1; d < 8; d++) {
          const testYaw = (normYaw + d * 45) % 360;
          if (hullClearAt(cx, cy, cz, testYaw)) {
            chosenYaw = testYaw;
            foundYaw = true;
            break;
          }
        }
        if (!foundYaw) continue;
      }

      let sight = collider ? measureRoadSightline(cx, cy, cz, chosenYaw, collider, 24, scaleX, scaleZ) : 24;
      if (collider && sight < 12) {
        for (let d = 0; d < 8; d++) {
          const testYaw = (normYaw + d * 45) % 360;
          if (!hullClearAt(cx, cy, cz, testYaw)) continue;
          const testSight = measureRoadSightline(cx, cy, cz, testYaw, collider, 24, scaleX, scaleZ);
          if (testSight > sight + 0.5) {
            sight = testSight;
            chosenYaw = testYaw;
          }
        }
      }
      const backSight = collider ? measureRoadSightline(cx, cy, cz, (chosenYaw + 180) % 360, collider, 6.5, scaleX, scaleZ) : 6.5;
      const score = sight + backSight * 1.4 - r * 0.14 - slopeGrad * 18;
      if (!best || score > best.score) {
        best = { x: cx, y: cy, z: cz, yawDeg: chosenYaw, score };
      }
      if (sight >= 18 && backSight >= 5.5 && slopeGrad <= 0.25 && r <= 16) {
        return { x: cx, y: cy, z: cz, yawDeg: chosenYaw };
      }
    }
  }
  if (best) return { x: best.x, y: best.y, z: best.z, yawDeg: best.yawDeg };
  return { x, y: y0, z, yawDeg: normYaw };
}

export function createInitialDriveState(
  pos: { x: number; y?: number; z: number },
  yawDeg: number,
  groundAt: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
  collider?: BuildingColliderQuery,
  cameraMode: DriveCameraMode = 'chase',
  cityNight = 0,
  scaleX = 1,
  scaleZ = 1,
  isWater?: (x: number, z: number) => boolean,
): DriveCarState {
  const bx = clamp(pos.x, bounds[0] + 100, bounds[2] - 100);
  const bz = clamp(pos.z, bounds[1] + 100, bounds[3] - 100);
  const spot = findClearDriveSpot(bx, bz, yawDeg, groundAt, collider, scaleX, scaleZ, isWater);
  return {
    x: spot.x,
    y: spot.y,
    z: spot.z,
    yawDeg: spot.yawDeg,
    pitchDeg: 0,
    rollDeg: 0,
    speed: 0,
    vx: 0,
    vz: 0,
    steerAngleRad: 0,
    wheelSpinRad: 0,
    braking: false,
    reversing: false,
    cruiseOn: false,
    autopilotOn: false,
    atRedLight: false,
    vehicleStyle: 'car',
    leanDeg: 0,
    cadencePhase: 0,
    bellRingAnim: 0,
    headlightsManual: null,
    headlightsLit: cityNight > 0.2,
    turnSignal: 0,
    cameraMode,
    steerInputSmoothed: 0,
    yawRateDeg: 0,
    reverseDwellSec: 0,
    suspPitchDeg: 0,
    suspPitchVel: 0,
    suspRollDeg: 0,
    suspRollVel: 0,
    suspBounceM: 0,
    suspBounceVel: 0,
    impactIntensity: 0,
    impactSoundCooldownSec: 0,
    prevGroundY: spot.y,
  };
}

export function createDriveChaseCamera(
  state: DriveCarState,
  groundAt: (x: number, z: number) => number,
  collider?: BuildingColliderQuery,
  scaleX = 1,
  scaleZ = 1,
): DriveChaseCamera {
  const chase: DriveChaseCamera = {
    x: state.x,
    y: state.y + CHASE_HEIGHT_M,
    z: state.z,
    lookX: state.x,
    lookY: state.y + 1.2,
    lookZ: state.z - 8,
    vx: 0,
    vy: 0,
    vz: 0,
    fovOffset: 4,
    rollDeg: 0,
    orbitYawDeg: 0,
    orbitPitchDeg: 0,
    orbitDistScale: 1,
    orbitReturning: false,
    orbitIdleSec: 0,
    lookAheadYawDeg: 0,
    shakePhase: 0,
    lastCameraMode: state.cameraMode,
    lastVehicleStyle: state.vehicleStyle,
  };
  stepDriveChaseCamera(chase, state, 0.016, groundAt, true, collider, scaleX, scaleZ, true);
  return chase;
}

/**
 * Step progressive Ackermann ground driving physics, true 2D tire grip & drift,
 * multi-hull oriented chassis building/water/cliff collision with restitution, wall-slide,
 * lever-arm yaw deflection torque (r x J), and spring-damper 4-wheel suspension.
 */
export function stepDriveMode(
  state: DriveCarState,
  input: DriveInput,
  dtRaw: number,
  groundAt: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
  collider?: BuildingColliderQuery,
  scaleX = 1,
  scaleZ = 1,
  envQuery?: DriveEnvironmentQuery,
): void {
  const dt = clamp(Number.isFinite(dtRaw) ? dtRaw : 0, 0, 0.08);
  if (dt <= 0) return;

  const sx = Math.max(0.25, scaleX);
  const sz = Math.max(0.25, scaleZ);
  const invSx = 1 / sx;
  const invSz = 1 / sz;

  const isBike = state.vehicleStyle === 'bike';
  const wheelbase = isBike ? BIKE_WHEELBASE_M : WHEELBASE_M;
  const wheelRadius = isBike ? BIKE_WHEEL_RADIUS_M : WHEEL_RADIUS_M;
  const hullProbes = isBike ? BIKE_HULL_PROBES : CAR_HULL_PROBES;

  const mult = clamp(input.speedMult ?? 1.0, 0.5, 3.0);
  const maxFwdSpeed = (input.boost ? (isBike ? 26 : 34) : (isBike ? 17.5 : 22)) * Math.min(2.1, 0.6 + mult * 0.5);
  const cruiseSpeed = (isBike ? 8.6 : 13.8) * Math.min(1.8, 0.65 + mult * 0.4);
  const maxRevSpeed = isBike ? 3.2 : 8.5;

  const throttle = clamp(Number.isFinite(input.throttle) ? input.throttle : 0, -1, 1);
  const steerIn = clamp(Number.isFinite(input.steer) ? input.steer : 0, -1, 1);
  const wetness = clamp(Number.isFinite(envQuery?.wetness) ? envQuery!.wetness! : 0, 0, 1);
  const snowAmt = clamp(Number.isFinite(envQuery?.snow) ? envQuery!.snow! : 0, 0, 1);
  state.atRedLight = false;

  // Initialize any newly added fields defensively when reusing partial/legacy state objects
  if (!Number.isFinite(state.steerInputSmoothed)) state.steerInputSmoothed = 0;
  if (!Number.isFinite(state.yawRateDeg)) state.yawRateDeg = 0;
  if (!Number.isFinite(state.reverseDwellSec)) state.reverseDwellSec = 0;
  if (!Number.isFinite(state.suspPitchDeg)) state.suspPitchDeg = 0;
  if (!Number.isFinite(state.suspPitchVel)) state.suspPitchVel = 0;
  if (!Number.isFinite(state.suspRollDeg)) state.suspRollDeg = 0;
  if (!Number.isFinite(state.suspRollVel)) state.suspRollVel = 0;
  if (!Number.isFinite(state.suspBounceM)) state.suspBounceM = 0;
  if (!Number.isFinite(state.suspBounceVel)) state.suspBounceVel = 0;
  if (!Number.isFinite(state.impactIntensity)) state.impactIntensity = 0;
  if (!Number.isFinite(state.impactSoundCooldownSec)) state.impactSoundCooldownSec = 0;
  if (!Number.isFinite(state.prevGroundY)) state.prevGroundY = state.y;

  state.impactSoundCooldownSec = Math.max(0, state.impactSoundCooldownSec - dt);
  state.impactIntensity *= Math.exp(-5.8 * dt);
  if (state.impactIntensity < 0.004) state.impactIntensity = 0;

  // Manual brake or reverse cancels auto-cruise
  if (input.brake || throttle < -0.15) {
    state.cruiseOn = false;
  }

  const initYawRad = state.yawDeg * RAD;
  const initFwdX = Math.sin(initYawRad);
  const initFwdZ = -Math.cos(initYawRad);
  const initRightX = Math.cos(initYawRad);
  const initRightZ = Math.sin(initYawRad);

  // Sample current terrain longitudinal & lateral slope before integrating drive forces
  const gFwd0 = safeGround(groundAt, state.x + initFwdX * 1.6 * invSx, state.z + initFwdZ * 1.6 * invSz);
  const gBack0 = safeGround(groundAt, state.x - initFwdX * 1.6 * invSx, state.z - initFwdZ * 1.6 * invSz);
  const sinRoadSlope = clamp((gFwd0 - gBack0) / 3.2, -0.75, 0.75);

  // True-metre 2D planar velocity decomposed into forward & lateral tire axes
  let velX = Number.isFinite(state.vx) ? state.vx * sx : initFwdX * state.speed;
  let velZ = Number.isFinite(state.vz) ? state.vz * sz : initFwdZ * state.speed;
  // Sync velocity cleanly when caller externally sets `state.speed` (e.g. unit test or teleport)
  const rawFwdDot = velX * initFwdX + velZ * initFwdZ;
  if (Math.abs(rawFwdDot - state.speed) > 1.5 && Math.hypot(velX, velZ) < 0.25 && Math.abs(state.speed) > 0.25) {
    velX = initFwdX * state.speed;
    velZ = initFwdZ * state.speed;
  }
  let vFwd = velX * initFwdX + velZ * initFwdZ;
  let vLat = velX * initRightX + velZ * initRightZ;
  const prevFwdSpeed = vFwd;

  let braking = false;
  if (input.brake) {
    braking = true;
    state.reverseDwellSec = 0;
    const brakeDecel = (isBike ? 22 : 25) * (1 - 0.16 * wetness - 0.22 * snowAmt);
    if (Math.abs(vFwd) <= brakeDecel * dt) vFwd = 0;
    else vFwd -= Math.sign(vFwd) * brakeDecel * dt;
  } else if (throttle > 0.05) {
    state.reverseDwellSec = 0;
    const baseAccel = (input.boost ? (isBike ? 15.0 : 17.2) : (isBike ? 10.2 : 11.4)) * (0.75 + 0.25 * mult);
    // Low-end torque curve makes starting from a stop crisp while tapering smoothly near top speed
    const speedFrac = clamp(Math.max(0, vFwd) / Math.max(1, maxFwdSpeed), 0, 1);
    const accel = baseAccel * (1.12 - 0.34 * speedFrac);
    if (vFwd < -0.2) {
      braking = true;
      vFwd = Math.min(0, vFwd + 22 * dt);
    } else {
      vFwd = Math.min(maxFwdSpeed, vFwd + accel * throttle * dt);
    }
  } else if (throttle < -0.05) {
    if (vFwd > 0.35) {
      braking = true;
      state.reverseDwellSec = REVERSE_DWELL_THRESHOLD_S;
      const brakeDecel = 22.5 * (1 - 0.14 * wetness - 0.18 * snowAmt);
      vFwd = Math.max(0, vFwd - brakeDecel * Math.abs(throttle) * dt);
    } else if (vFwd > 0.02) {
      braking = true;
      vFwd = 0;
      if (state.reverseDwellSec <= 0) state.reverseDwellSec = REVERSE_DWELL_THRESHOLD_S;
    } else if (state.reverseDwellSec > 0) {
      // Hold briefly at 0 m/s before flipping into reverse so quick braking taps never snap backwards
      braking = true;
      vFwd = 0;
      state.reverseDwellSec = Math.max(0, state.reverseDwellSec - dt);
    } else {
      vFwd = Math.max(-maxRevSpeed, vFwd - 8.5 * Math.abs(throttle) * dt);
    }
  } else if (state.cruiseOn) {
    state.reverseDwellSec = 0;
    const err = cruiseSpeed - vFwd;
    const a = clamp(err * 1.8, -8, 7.5);
    vFwd = clamp(vFwd + a * dt, 0, maxFwdSpeed);
  } else {
    state.reverseDwellSec = 0;
    // Smooth coasting engine-braking + rolling + aerodynamic drag
    const drag = 1.85 + Math.abs(vFwd) * 0.036;
    if (Math.abs(vFwd) <= drag * dt) vFwd = 0;
    else vFwd -= Math.sign(vFwd) * drag * dt;
  }

  // Real longitudinal slope gravity (uphill requires real throttle, downhill builds gentle momentum)
  if (!braking && (Math.abs(vFwd) > 0.08 || Math.abs(throttle) > 0.05 || Math.abs(sinRoadSlope) > 0.14)) {
    const slopeGravity = -9.81 * sinRoadSlope * 0.56;
    vFwd = clamp(vFwd + slopeGravity * dt, -maxRevSpeed, maxFwdSpeed * 1.08);
    if (Math.abs(throttle) <= 0.05 && !state.cruiseOn && Math.abs(sinRoadSlope) < 0.08 && Math.abs(vFwd) < 0.06) {
      vFwd = 0;
    }
  }

  state.braking = braking;
  state.reversing = vFwd < -0.25;

  // Progressive non-linear steering: silky micro-corrections on short taps, nimble lock when held,
  // and snappy self-centering when released.
  const steerAbs = Math.abs(steerIn);
  const steerRampRate = steerAbs > 0.05
    ? (Math.sign(steerIn) !== Math.sign(state.steerInputSmoothed) && Math.abs(state.steerInputSmoothed) > 0.08 ? 11.5 : 5.4)
    : 12.5;
  state.steerInputSmoothed += (steerIn - state.steerInputSmoothed) * (1 - Math.exp(-steerRampRate * dt));
  if (steerAbs < 0.01 && Math.abs(state.steerInputSmoothed) < 0.004) state.steerInputSmoothed = 0;
  const shapedSteer = Math.sign(state.steerInputSmoothed) * (0.52 * Math.abs(state.steerInputSmoothed) + 0.48 * state.steerInputSmoothed * state.steerInputSmoothed);

  // Speed-sensitive Ackermann steering envelope (tight 34 deg parking/alley lock, calm highway precision)
  const absSpeed = Math.abs(vFwd);
  const lowSpeedLock = MAX_STEER_RAD;
  const highSpeedRatio = clamp((absSpeed - 4.5) / 26, 0, 1);
  const maxSteerAtSpeed = lowSpeedLock * (1 - 0.72 * Math.sqrt(highSpeedRatio));
  const targetSteer = shapedSteer * maxSteerAtSpeed;
  const steerWheelBlend = 1 - Math.exp(-(steerAbs > 0.05 ? 11.0 : 13.5) * dt);
  state.steerAngleRad += (targetSteer - state.steerAngleRad) * steerWheelBlend;

  state.turnSignal = Math.abs(state.steerAngleRad) > 0.11 ? (state.steerAngleRad > 0 ? 1 : -1) : 0;

  // Physically bounded Ackermann yaw rate (caps peak lateral G so brief taps never spin into walls)
  const gripMult = 1 - 0.22 * wetness - 0.30 * snowAmt;
  const maxLatAccel = (isBike ? 9.8 : 9.4) * gripMult * (input.brake ? 1.12 : 1.0);
  let omegaRad = 0;
  if (absSpeed > 0.06) {
    const rawOmega = (vFwd / wheelbase) * Math.tan(state.steerAngleRad);
    const maxOmega = absSpeed > 3.5 ? maxLatAccel / absSpeed : 2.25;
    omegaRad = clamp(rawOmega, -maxOmega, maxOmega);
    // Subtle handbrake kick helps initiate tight urban hairpin turns cleanly
    if (input.brake && absSpeed > 5.0 && Math.abs(shapedSteer) > 0.15) {
      omegaRad *= 1.24;
    }
    state.yawDeg = (((state.yawDeg + omegaRad * DEG * dt) % 360) + 360) % 360;
  } else if (Math.abs(steerIn) > 0.15 && Math.abs(throttle) > 0.05) {
    // Gentle crawl turn when pulling away from a tight curb
    state.yawDeg = (((state.yawDeg + steerIn * 34 * dt) % 360) + 360) % 360;
  }

  // Apply damped collision angular deflection velocity (`yawRateDeg` from r x J corner impacts)
  if (Math.abs(state.yawRateDeg) > 0.05) {
    state.yawDeg = (((state.yawDeg + state.yawRateDeg * dt) % 360) + 360) % 360;
    const alignRate = isBike ? 10.5 : 8.8;
    state.yawRateDeg *= Math.exp(-alignRate * dt);
    if (Math.abs(state.yawRateDeg) < 0.08) state.yawRateDeg = 0;
  }

  // Physically derived centripetal cornering lean angle for Street-Bike mode (up to ±16°)
  const targetLeanDeg = isBike
    ? clamp(Math.atan((vFwd * omegaRad) / 9.81) * DEG * 1.15, -16, 16)
    : 0;
  state.leanDeg += (targetLeanDeg - state.leanDeg) * (1 - Math.exp(-9.5 * dt));
  if (Math.abs(state.leanDeg) < 0.02 && targetLeanDeg === 0) state.leanDeg = 0;
  state.bellRingAnim = Math.max(0, state.bellRingAnim - dt * 2.4);
  state.cadencePhase = (state.cadencePhase + absSpeed * dt * 0.85) % (Math.PI * 200);

  const yawRad = state.yawDeg * RAD;
  const fwdX = Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);
  const rightX = Math.cos(yawRad);
  const rightZ = Math.sin(yawRad);

  // Lateral tire grip & controlled slip: crisp tracking on dry asphalt, smooth power-slide on handbrake/wet/snow
  const deltaYawRad = omegaRad * dt;
  // Centrifugal transfer into subtle slip only during hard handbrake / wet high-speed turns
  if (input.brake && absSpeed > 5.5) {
    vLat += -vFwd * deltaYawRad * 0.55;
  } else if (wetness + snowAmt > 0.15 && absSpeed > 8.0) {
    vLat += -vFwd * deltaYawRad * (0.14 * wetness + 0.22 * snowAmt);
  }
  const latGripRate = input.brake
    ? 3.4 * gripMult
    : (isBike ? 14.0 : 12.5) * gripMult;
  vLat *= Math.exp(-latGripRate * dt);
  if (Math.abs(vLat) < 0.015) vLat = 0;

  // Reconstruct true-metre planar velocity after drive/grip forces
  velX = fwdX * vFwd + rightX * vLat;
  velZ = fwdZ * vFwd + rightZ * vLat;

  const fireImpact = (intensityRaw: number, kind: 'wall' | 'curb' | 'water') => {
    const intensity = clamp(intensityRaw, 0, 1);
    if (intensity <= 0.04) return;
    state.impactIntensity = Math.max(state.impactIntensity, intensity);
    if (state.impactSoundCooldownSec <= 0) {
      state.impactSoundCooldownSec = kind === 'curb' ? 0.16 : 0.20;
      envQuery?.onImpact?.(intensity, kind);
    }
  };

  // Substepped swept motion + multi-hull oriented chassis collision (eliminates bumper clipping & wall tunneling!)
  let curX = state.x;
  let curZ = state.z;
  let curY = safeGround(groundAt, curX, curZ);
  const totalStepDist = Math.hypot(velX * dt, velZ * dt);
  const substeps = clamp(Math.ceil(totalStepDist / 0.45), 1, 4);
  const subDt = dt / substeps;

  for (let sub = 0; sub < substeps; sub++) {
    const stepPrevX = curX;
    const stepPrevZ = curZ;
    const stepPrevY = curY;
    curX = clamp(curX + velX * subDt * invSx, bounds[0] + 60, bounds[2] - 60);
    curZ = clamp(curZ + velZ * subDt * invSz, bounds[1] + 60, bounds[3] - 60);
    curY = safeGround(groundAt, curX, curZ);

    // 1. Multi-hull building/structure collision with restitution, Coulomb wall-slide & r x J yaw deflection
    if (collider) {
      let hitAny = false;
      let deepestPen = 0;
      let domNx = 0;
      let domNz = 0;
      let domLever = 0;
      const hullY = curY;
      for (let pass = 0; pass < 2; pass++) {
        let minPushX = 0;
        let maxPushX = 0;
        let minPushZ = 0;
        let maxPushZ = 0;
        let passHit = false;
        for (let pi = 0; pi < hullProbes.length; pi++) {
          const probe = hullProbes[pi];
          const offX = fwdX * probe.lever * invSx;
          const offZ = fwdZ * probe.lever * invSz;
          const px = curX + offX;
          const pz = curZ + offZ;
          scratchProbe.x = px;
          scratchProbe.y = hullY + probe.yOff;
          scratchProbe.z = pz;
          let hit;
          if (pass === 0 && totalStepDist > 0.55 && typeof collider.sweepSphere === 'function') {
            scratchFrom.x = stepPrevX + offX;
            scratchFrom.y = stepPrevY + probe.yOff;
            scratchFrom.z = stepPrevZ + offZ;
            hit = collider.sweepSphere(scratchFrom, scratchProbe, probe.radius, { verticalRadius: 0.84 });
          } else {
            hit = collider.resolveSphere(scratchProbe, probe.radius, { verticalRadius: 0.84 });
          }
          if (hit.hit) {
            passHit = true;
            hitAny = true;
            const dpx = scratchProbe.x - px;
            const dpz = scratchProbe.z - pz;
            if (dpx < minPushX) minPushX = dpx;
            if (dpx > maxPushX) maxPushX = dpx;
            if (dpz < minPushZ) minPushZ = dpz;
            if (dpz > maxPushZ) maxPushZ = dpz;
            const penM = Math.hypot(dpx * sx, dpz * sz);
            if (penM >= deepestPen) {
              deepestPen = penM;
              const rawNx = (Number.isFinite(hit.nx) ? hit.nx : 0) / sx;
              const rawNz = (Number.isFinite(hit.nz) ? hit.nz : 0) / sz;
              const nLen = Math.hypot(rawNx, rawNz);
              if (nLen > 1e-6) {
                domNx = rawNx / nLen;
                domNz = rawNz / nLen;
              } else if (penM > 1e-6) {
                domNx = (dpx * sx) / penM;
                domNz = (dpz * sz) / penM;
              }
              domLever = probe.lever;
            }
          }
        }
        if (!passHit) break;
        // Directional envelope push-out avoids 3x over-push when all 3 hull spheres graze the same facade
        curX = clamp(curX + minPushX + maxPushX, bounds[0] + 60, bounds[2] - 60);
        curZ = clamp(curZ + minPushZ + maxPushZ, bounds[1] + 60, bounds[3] - 60);
      }

      if (hitAny && (domNx !== 0 || domNz !== 0)) {
        curY = safeGround(groundAt, curX, curZ);
        const vn = velX * domNx + velZ * domNz;
        if (vn < 0) {
          const impactSpeed = -vn;
          const restitution = impactSpeed > 3.2 ? 0.28 : impactSpeed > 1.2 ? 0.16 : 0.06;
          const jN = -(1 + restitution) * vn;
          velX += domNx * jN;
          velZ += domNz * jN;

          // Coulomb tangential scrape friction (smooth glancing slide along building facades)
          const tx = -domNz;
          const tz = domNx;
          const vt = velX * tx + velZ * tz;
          const scrapeMu = 0.22;
          const dampT = Math.min(Math.abs(vt), scrapeMu * jN);
          if (Math.abs(vt) > 1e-4) {
            velX -= Math.sign(vt) * dampT * tx;
            velZ -= Math.sign(vt) * dampT * tz;
          }

          // Exact 2D lever-arm yaw deflection torque (r x J): front-corner clips deflect nose parallel to wall!
          if (Math.abs(domLever) > 0.05 && impactSpeed > 0.6) {
            const rx = fwdX * domLever;
            const rz = fwdZ * domLever;
            const torque = (rx * domNz - rz * domNx) * jN;
            const inertia = isBike ? 1.1 : 2.6;
            const deltaOmegaDeg = clamp((torque / inertia) * DEG * 0.42, -140, 140);
            state.yawRateDeg = clamp(state.yawRateDeg + deltaOmegaDeg, -165, 165);
          }

          // Kick chassis suspension & impact shake proportional to impulse
          const impFwd = (domNx * fwdX + domNz * fwdZ) * jN;
          const impRight = (domNx * rightX + domNz * rightZ) * jN;
          state.suspPitchVel = clamp(state.suspPitchVel + impFwd * 4.5, -55, 55);
          state.suspRollVel = clamp(state.suspRollVel - impRight * 5.2, -65, 65);
          state.suspBounceVel = clamp(state.suspBounceVel + Math.min(impactSpeed * 0.16, 1.3), -1.8, 1.8);

          if (impactSpeed > 4.5) state.cruiseOn = false;
          fireImpact((impactSpeed - 0.8) / 14, 'wall');
        }
      }
    }

    // 2. Water / riverbank guardrail barrier (never drive or creep underwater into Kamo River / bays; bridges pass cleanly!)
    if (envQuery?.isWater) {
      const noseLever = isBike ? 0.65 : 1.45;
      const tailLever = isBike ? -0.60 : -1.35;
      const halfWidth = isBike ? 0.35 : 0.82;
      const hullWaterHit = (cx: number, cz: number): { hit: boolean; x: number; z: number; lever: number } => {
        if (envQuery.isWater!(cx, cz)) return { hit: true, x: cx, z: cz, lever: 0 };
        const fx = cx + fwdX * noseLever * invSx;
        const fz = cz + fwdZ * noseLever * invSz;
        if (envQuery.isWater!(fx, fz)) return { hit: true, x: fx, z: fz, lever: noseLever };
        const flx = fx - rightX * halfWidth * invSx;
        const flz = fz - rightZ * halfWidth * invSz;
        if (envQuery.isWater!(flx, flz)) return { hit: true, x: flx, z: flz, lever: noseLever };
        const frx = fx + rightX * halfWidth * invSx;
        const frz = fz + rightZ * halfWidth * invSz;
        if (envQuery.isWater!(frx, frz)) return { hit: true, x: frx, z: frz, lever: noseLever };
        const rx = cx + fwdX * tailLever * invSx;
        const rz = cz + fwdZ * tailLever * invSz;
        if (envQuery.isWater!(rx, rz)) return { hit: true, x: rx, z: rz, lever: tailLever };
        return { hit: false, x: cx, z: cz, lever: 0 };
      };
      const wHit = hullWaterHit(curX, curZ);
      if (wHit.hit) {
        const sampleX = wHit.x;
        const sampleZ = wHit.z;
        // Multi-radius dry-shore normal estimate (works cleanly on both narrow canals and wide bays)
        let snx = 0;
        let snz = 0;
        for (const probeD of [1.8, 4.8]) {
          const wE = envQuery.isWater(sampleX + probeD * invSx, sampleZ) ? 1 : 0;
          const wW = envQuery.isWater(sampleX - probeD * invSx, sampleZ) ? 1 : 0;
          const wS = envQuery.isWater(sampleX, sampleZ + probeD * invSz) ? 1 : 0;
          const wN = envQuery.isWater(sampleX, sampleZ - probeD * invSz) ? 1 : 0;
          const gx = wW - wE;
          const gz = wN - wS;
          if (gx !== 0 || gz !== 0) {
            snx += gx;
            snz += gz;
            break;
          }
        }
        const sLen = Math.hypot(snx, snz);
        if (sLen > 1e-4) {
          snx /= sLen;
          snz /= sLen;
        } else {
          // Fallback: push directly back toward previous dry position (or opposite travel velocity)
          const bx = (stepPrevX - curX) * sx;
          const bz = (stepPrevZ - curZ) * sz;
          const bLen = Math.hypot(bx, bz);
          if (bLen > 1e-4) {
            snx = bx / bLen;
            snz = bz / bLen;
          } else {
            const vLen = Math.hypot(velX, velZ);
            snx = vLen > 1e-4 ? -velX / vLen : -fwdX;
            snz = vLen > 1e-4 ? -velZ / vLen : -fwdZ;
          }
        }
        // Zero-creep guarantee: revert strictly to the last dry hull position (never allow creeping
        // into water under sustained full throttle), nudging shoreward only if the nudged pose is dry.
        const prevWet = hullWaterHit(stepPrevX, stepPrevZ).hit;
        if (!prevWet) {
          const candX = clamp(stepPrevX + snx * 0.14 * invSx, bounds[0] + 60, bounds[2] - 60);
          const candZ = clamp(stepPrevZ + snz * 0.14 * invSz, bounds[1] + 60, bounds[3] - 60);
          if (!hullWaterHit(candX, candZ).hit) {
            curX = candX;
            curZ = candZ;
          } else {
            curX = stepPrevX;
            curZ = stepPrevZ;
          }
        } else {
          // Rescue if already intersecting shoreline (e.g. tight turn near bank edge)
          let rescued = false;
          for (const dOut of [0.35, 0.9, 1.8, 3.2]) {
            const candX = clamp(stepPrevX + snx * dOut * invSx, bounds[0] + 60, bounds[2] - 60);
            const candZ = clamp(stepPrevZ + snz * dOut * invSz, bounds[1] + 60, bounds[3] - 60);
            if (!hullWaterHit(candX, candZ).hit) {
              curX = candX;
              curZ = candZ;
              rescued = true;
              break;
            }
          }
          if (!rescued) {
            curX = stepPrevX;
            curZ = stepPrevZ;
          }
        }
        curY = safeGround(groundAt, curX, curZ);
        const wvn = velX * snx + velZ * snz;
        if (wvn < 0) {
          const wImp = -wvn;
          const wRest = wImp > 2.5 ? 0.24 : 0.08;
          const wJn = -(1 + wRest) * wvn;
          velX += snx * wJn;
          velZ += snz * wJn;
          // Coulomb tangential scrape along stone river embankment (zero creep, smooth glancing slide)
          const wtx = -snz;
          const wtz = snx;
          const wvt = velX * wtx + velZ * wtz;
          const wDampT = Math.min(Math.abs(wvt), 0.28 * wJn);
          if (Math.abs(wvt) > 1e-4) {
            velX -= Math.sign(wvt) * wDampT * wtx;
            velZ -= Math.sign(wvt) * wDampT * wtz;
          }
          if (Math.abs(wHit.lever) > 0.1 && wImp > 0.6) {
            const rx = fwdX * wHit.lever;
            const rz = fwdZ * wHit.lever;
            state.yawRateDeg = clamp(state.yawRateDeg + clamp(((rx * snz - rz * snx) * wJn / 2.4) * DEG * 0.35, -90, 90), -140, 140);
          }
          state.suspBounceVel = clamp(state.suspBounceVel + Math.min(wImp * 0.12, 0.9), -1.5, 1.5);
          if (wImp > 3.5) state.cruiseOn = false;
          fireImpact((wImp - 0.6) / 12, 'water');
        }
      }
    }

    // 3. Steep-cliff / vertical embankment barrier (> ~32 deg slopes deflect cleanly along hillside contour)
    const cgx = (safeGround(groundAt, curX + 1.6 * invSx, curZ) - safeGround(groundAt, curX - 1.6 * invSx, curZ)) / 3.2;
    const cgz = (safeGround(groundAt, curX, curZ + 1.6 * invSz) - safeGround(groundAt, curX, curZ - 1.6 * invSz)) / 3.2;
    const gradMag = Math.hypot(cgx, cgz);
    if (gradMag > STEEP_CLIFF_GRAD) {
      const downNx = -cgx / gradMag;
      const downNz = -cgz / gradMag;
      const uphillVel = -(velX * downNx + velZ * downNz);
      if (uphillVel > 0) {
        const pushBack = clamp((gradMag - STEEP_CLIFF_GRAD) * 1.4, 0.05, 0.55);
        curX = clamp(stepPrevX + downNx * pushBack * invSx, bounds[0] + 60, bounds[2] - 60);
        curZ = clamp(stepPrevZ + downNz * pushBack * invSz, bounds[1] + 60, bounds[3] - 60);
        curY = safeGround(groundAt, curX, curZ);
        velX += downNx * (uphillVel * 1.15 + 1.2);
        velZ += downNz * (uphillVel * 1.15 + 1.2);
        if (uphillVel > 3.5) {
          state.cruiseOn = false;
          fireImpact((uphillVel - 1.0) / 14, 'curb');
        }
      }
    }
  }

  const nextX = curX;
  const nextZ = curZ;
  const nextY = curY;

  // Keep signed forward speed & planar velocity synced directly to post-impulse velocity
  // so bounce restitution & oblique wall-slide momentum carry accurately into the next frame.
  const resolvedFwd = velX * fwdX + velZ * fwdZ;
  state.speed = clamp(resolvedFwd, -maxRevSpeed, maxFwdSpeed * 1.08);
  const maxPlanar = Math.max(maxFwdSpeed * 1.08, maxRevSpeed);
  const planarMag = Math.hypot(velX, velZ);
  if (planarMag > maxPlanar && planarMag > 1e-4) {
    const s = maxPlanar / planarMag;
    velX *= s;
    velZ *= s;
  }
  state.vx = velX * invSx;
  state.vz = velZ * invSz;
  state.x = nextX;
  state.z = nextZ;
  state.y = nextY;
  state.wheelSpinRad = (state.wheelSpinRad + (state.speed * dt) / wheelRadius) % (Math.PI * 200);

  // Detect sharp curb / bridge-lip elevation steps for tactile spring suspension hop
  const dyStep = nextY - state.prevGroundY;
  state.prevGroundY = nextY;
  const expectedSlopeDy = sinRoadSlope * state.speed * dt;
  const curbDelta = dyStep - expectedSlopeDy;
  if (Math.abs(curbDelta) > 0.055 && Math.abs(curbDelta) < 0.45 && absSpeed > 1.2) {
    state.suspBounceVel = clamp(state.suspBounceVel + curbDelta * 3.8, -1.2, 1.2);
    state.suspPitchVel = clamp(state.suspPitchVel + curbDelta * 14, -22, 22);
    if (Math.abs(curbDelta) > 0.11 && absSpeed > 5.0) {
      fireImpact(clamp(absSpeed / 22, 0.12, 0.42), 'curb');
    }
  }

  // Spring-damper 4-wheel chassis suspension (acceleration squat, brake dive, corner roll, bounce)
  const longAccel = clamp((state.speed - prevFwdSpeed) / dt, -26, 20);
  const latAccel = clamp(state.speed * omegaRad, -12, 12);
  const targetSuspPitch = isBike ? clamp(longAccel * 0.10, -2.5, 2.2) : clamp(longAccel * 0.16, -3.4, 2.4);
  const targetSuspRoll = isBike ? 0 : clamp(-latAccel * 0.42, -4.2, 4.2);

  // Semi-implicit Euler spring-damper (stiff, well-damped automotive coilovers; strictly unconditionally stable for dt<=0.08)
  const kPitch = 46;
  const cPitch = 9.5;
  state.suspPitchVel += ((targetSuspPitch - state.suspPitchDeg) * kPitch - state.suspPitchVel * cPitch) * dt;
  state.suspPitchDeg = clamp(state.suspPitchDeg + state.suspPitchVel * dt, -6.5, 5.5);

  const kRoll = 42;
  const cRoll = 9.0;
  state.suspRollVel += ((targetSuspRoll - state.suspRollDeg) * kRoll - state.suspRollVel * cRoll) * dt;
  state.suspRollDeg = clamp(state.suspRollDeg + state.suspRollVel * dt, -7.5, 7.5);

  const kBounce = 78;
  const cBounce = 11.5;
  state.suspBounceVel += (-state.suspBounceM * kBounce - state.suspBounceVel * cBounce) * dt;
  state.suspBounceM = clamp(state.suspBounceM + state.suspBounceVel * dt, -0.14, 0.18);

  // Terrain slope hugging (pitch & roll sampled across wheelbase & track width)
  const gFwd = safeGround(groundAt, nextX + fwdX * 1.6 * invSx, nextZ + fwdZ * 1.6 * invSz);
  const gBack = safeGround(groundAt, nextX - fwdX * 1.6 * invSx, nextZ - fwdZ * 1.6 * invSz);
  const gRight = safeGround(groundAt, nextX + rightX * 0.95 * invSx, nextZ + rightZ * 0.95 * invSz);
  const gLeft = safeGround(groundAt, nextX - rightX * 0.95 * invSx, nextZ - rightZ * 0.95 * invSz);
  const targetPitch = clamp(Math.atan2(gFwd - gBack, 3.2) * DEG, -24, 24);
  const targetRoll = clamp(Math.atan2(gLeft - gRight, 1.9) * DEG, -18, 18);
  const tiltAlpha = 1 - Math.exp(-10 * dt);
  state.pitchDeg += (targetPitch - state.pitchDeg) * tiltAlpha;
  state.rollDeg += (targetRoll - state.rollDeg) * tiltAlpha;

  const nightAmt = clamp(Number.isFinite(input.cityNight) ? input.cityNight! : 0, 0, 1);
  state.headlightsLit = state.headlightsManual !== null ? state.headlightsManual : nightAmt > 0.18;
}

/**
 * Smoothly apply a Kyoto lane-following Auto-Drive step onto `DriveCarState` (works for both
 * Car and Street-Bike styles, smoothly gliding into the left lane with realistic lean & slope hugging).
 */
export function applyAutopilotStepToDriveState(
  state: DriveCarState,
  step: AutopilotStepResult,
  dtRaw: number,
  groundAt: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
  scaleX = 1,
  scaleZ = 1,
  cityNight = 0,
): void {
  const dt = clamp(Number.isFinite(dtRaw) ? dtRaw : 0.016, 0.001, 0.08);
  const invSx = 1 / Math.max(0.25, scaleX);
  const invSz = 1 / Math.max(0.25, scaleZ);
  const isBike = state.vehicleStyle === 'bike';
  const wheelRadius = isBike ? BIKE_WHEEL_RADIUS_M : WHEEL_RADIUS_M;

  const prevX = state.x;
  const prevZ = state.z;
  const prevYaw = state.yawDeg;

  const posBlend = 1 - Math.exp(-11 * dt);
  const rawDx = (step.x - state.x) * posBlend;
  const rawDz = (step.z - state.z) * posBlend;
  const rawDist = Math.hypot(rawDx, rawDz);
  // Cap off-road snap speed so activating Auto-Drive away from a street glides smoothly instead of jumping (M3)
  const maxStepM = Math.max(step.speedMps * 1.45, 14) * dt;
  const scaleStep = rawDist > maxStepM && rawDist > 1e-4 ? maxStepM / rawDist : 1;
  const nextX = clamp(state.x + rawDx * scaleStep, bounds[0] + 60, bounds[2] - 60);
  const nextZ = clamp(state.z + rawDz * scaleStep, bounds[1] + 60, bounds[3] - 60);
  const nextY = safeGround(groundAt, nextX, nextZ);

  const yawDelta = ((step.yawDeg - prevYaw + 540) % 360) - 180;
  const yawBlend = 1 - Math.exp(-9.5 * dt);
  state.yawDeg = (((prevYaw + yawDelta * yawBlend) % 360) + 360) % 360;

  state.vx = (nextX - prevX) / dt;
  state.vz = (nextZ - prevZ) / dt;
  state.x = nextX;
  state.z = nextZ;
  state.y = nextY;
  state.speed = step.speedMps;
  state.braking = step.braking;
  state.reversing = false;
  state.atRedLight = step.atRedLight;
  state.turnSignal = step.turnSignal;
  state.steerAngleRad += (step.steerAngleRad - state.steerAngleRad) * (1 - Math.exp(-10 * dt));
  state.wheelSpinRad = (state.wheelSpinRad + (state.speed * dt) / wheelRadius) % (Math.PI * 200);
  state.cadencePhase = (state.cadencePhase + Math.abs(state.speed) * dt * 0.85) % (Math.PI * 200);
  state.bellRingAnim = Math.max(0, state.bellRingAnim - dt * 2.4);

  const yawRateRad = (yawDelta * yawBlend * RAD) / dt;
  const targetLeanDeg = isBike
    ? clamp(Math.atan((state.speed * yawRateRad) / 9.81) * DEG * 1.15, -15, 15)
    : 0;
  state.leanDeg += (targetLeanDeg - state.leanDeg) * (1 - Math.exp(-8.5 * dt));

  const yawRad = state.yawDeg * RAD;
  const fwdX = Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);
  const rightX = Math.cos(yawRad);
  const rightZ = Math.sin(yawRad);
  const gFwd = safeGround(groundAt, nextX + fwdX * 1.6 * invSx, nextZ + fwdZ * 1.6 * invSz);
  const gBack = safeGround(groundAt, nextX - fwdX * 1.6 * invSx, nextZ - fwdZ * 1.6 * invSz);
  const gRight = safeGround(groundAt, nextX + rightX * 0.95 * invSx, nextZ + rightZ * 0.95 * invSz);
  const gLeft = safeGround(groundAt, nextX - rightX * 0.95 * invSx, nextZ - rightZ * 0.95 * invSz);
  const tiltAlpha = 1 - Math.exp(-10 * dt);
  state.pitchDeg += (clamp(Math.atan2(gFwd - gBack, 3.2) * DEG, -24, 24) - state.pitchDeg) * tiltAlpha;
  state.rollDeg += (clamp(Math.atan2(gLeft - gRight, 1.9) * DEG, -18, 18) - state.rollDeg) * tiltAlpha;

  const nightAmt = clamp(Number.isFinite(cityNight) ? cityNight : 0, 0, 1);
  state.headlightsLit = state.headlightsManual !== null ? state.headlightsManual : nightAmt > 0.18;
}

/** Synthesize a crisp WebAudio resonant brass bicycle bell (or polite city horn for car) with 0 asset bytes. */
let bellAudioCtx: AudioContext | null = null;

export function disposeDriveBellAudio(): void {
  if (!bellAudioCtx) return;
  const ctx = bellAudioCtx;
  bellAudioCtx = null;
  try {
    void ctx.close().catch(() => {});
  } catch {
    // Ignore close errors during page teardown.
  }
}

export function playDriveBellSound(style: DriveVehicleStyle, enabled = true): void {
  if (!enabled || typeof window === 'undefined') return;
  const Ctor = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return;
  const schedule = (ctx: AudioContext) => {
    try {
      const t0 = ctx.currentTime;
      if (style === 'bike') {
        // Twin-harmonic brass bicycle bell ("chirin-chirin!")
        for (const offset of [0, 0.11]) {
          const start = t0 + offset;
          for (const [freq, gainPeak, dur] of [
            [2280, 0.11, 0.48],
            [4590, 0.055, 0.34],
            [6840, 0.025, 0.22],
          ] as const) {
            const osc = ctx.createOscillator();
            const g = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, start);
            g.gain.setValueAtTime(0.0001, start);
            g.gain.exponentialRampToValueAtTime(gainPeak, start + 0.006);
            g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
            osc.connect(g);
            g.connect(ctx.destination);
            osc.start(start);
            osc.stop(start + dur + 0.02);
          }
        }
      } else {
        // Soft dual-tone Japanese compact car horn (400 Hz + 500 Hz)
        for (const freq of [400, 500]) {
          const osc = ctx.createOscillator();
          const filter = ctx.createBiquadFilter();
          const g = ctx.createGain();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(freq, t0);
          filter.type = 'lowpass';
          filter.frequency.setValueAtTime(1150, t0);
          g.gain.setValueAtTime(0.0001, t0);
          g.gain.exponentialRampToValueAtTime(0.045, t0 + 0.015);
          g.gain.setValueAtTime(0.045, t0 + 0.18);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.26);
          osc.connect(filter);
          filter.connect(g);
          g.connect(ctx.destination);
          osc.start(t0);
          osc.stop(t0 + 0.28);
        }
      }
    } catch {
      // Ignore WebAudio node scheduling errors.
    }
  };
  try {
    bellAudioCtx ??= new Ctor();
    const ctx = bellAudioCtx;
    if (ctx.state === 'suspended') {
      void ctx.resume().then(() => {
        if (bellAudioCtx === ctx && ctx.state === 'running') schedule(ctx);
      }).catch(() => {});
    } else if (ctx.state === 'running') {
      schedule(ctx);
    }
  } catch {
    // Audio playback is optional when blocked by autoplay policy.
  }
}

/** Synthesize a damped low-end body thud / curb bump / guardrail knock with 0 asset bytes. */
export function playDriveImpactSound(
  intensityRaw: number,
  kind: 'wall' | 'curb' | 'water' = 'wall',
  enabled = true,
): void {
  if (!enabled || typeof window === 'undefined') return;
  const intensity = clamp(Number.isFinite(intensityRaw) ? intensityRaw : 0, 0, 1);
  if (intensity < 0.06) return;
  const Ctor = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return;
  const schedule = (ctx: AudioContext) => {
    try {
      const t0 = ctx.currentTime;
      const gainPeak = (kind === 'curb' ? 0.075 : 0.14) * intensity;
      // Low chassis thud oscillator (pitch drop 125 -> 42 Hz)
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'triangle';
      const startFreq = kind === 'water' ? 160 : kind === 'curb' ? 105 : 132;
      osc.frequency.setValueAtTime(startFreq, t0);
      osc.frequency.exponentialRampToValueAtTime(38, t0 + 0.14);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gainPeak, t0 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + (kind === 'curb' ? 0.12 : 0.20));
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.22);
    } catch {
      // Ignore WebAudio scheduling errors.
    }
  };
  try {
    bellAudioCtx ??= new Ctor();
    const ctx = bellAudioCtx;
    if (ctx.state === 'suspended') {
      void ctx.resume().then(() => {
        if (bellAudioCtx === ctx && ctx.state === 'running') schedule(ctx);
      }).catch(() => {});
    } else if (ctx.state === 'running') {
      schedule(ctx);
    }
  } catch {
    // Audio playback is optional when blocked by autoplay policy.
  }
}

export function orbitDriveChaseCamera(
  chase: DriveChaseCamera,
  deltaYawDeg: number,
  deltaPitchDeg: number,
  cameraMode: DriveCameraMode = 'chase',
): void {
  if (!Number.isFinite(deltaYawDeg) || !Number.isFinite(deltaPitchDeg)) return;
  chase.orbitReturning = false;
  chase.orbitIdleSec = 0;
  if (cameraMode === 'hood') {
    chase.orbitYawDeg = clamp(chase.orbitYawDeg + deltaYawDeg, -75, 75);
    chase.orbitPitchDeg = clamp(chase.orbitPitchDeg + deltaPitchDeg, -18, 35);
    return;
  }
  let y = (chase.orbitYawDeg + deltaYawDeg) % 360;
  if (y > 180) y -= 360;
  if (y < -180) y += 360;
  chase.orbitYawDeg = y;
  chase.orbitPitchDeg = clamp(chase.orbitPitchDeg + deltaPitchDeg, -12, 62);
}

export function zoomDriveChaseCamera(chase: DriveChaseCamera, factor: number): void {
  if (!Number.isFinite(factor) || factor <= 0) return;
  chase.orbitDistScale = clamp(chase.orbitDistScale * factor, 0.55, 2.5);
}

export function resetDriveChaseCameraOrbit(chase: DriveChaseCamera, instant = false): void {
  chase.orbitIdleSec = 0;
  if (instant) {
    chase.orbitYawDeg = 0;
    chase.orbitPitchDeg = 0;
    chase.orbitDistScale = 1;
    chase.orbitReturning = false;
  } else {
    chase.orbitReturning = true;
  }
}

export function stepDriveChaseCamera(
  chase: DriveChaseCamera,
  state: DriveCarState,
  dtRaw: number,
  groundAt: (x: number, z: number) => number,
  reducedMotion: boolean,
  collider?: BuildingColliderQuery,
  scaleX = 1,
  scaleZ = 1,
  snap = false,
  orbitDragging = false,
): void {
  const dt = clamp(Number.isFinite(dtRaw) ? dtRaw : 0.016, 0.001, 0.08);
  const sx = Math.max(0.25, scaleX);
  const sz = Math.max(0.25, scaleZ);
  const invSx = 1 / sx;
  const invSz = 1 / sz;

  if (!Number.isFinite(chase.orbitIdleSec)) chase.orbitIdleSec = 0;
  if (!Number.isFinite(chase.lookAheadYawDeg)) chase.lookAheadYawDeg = 0;
  if (!Number.isFinite(chase.shakePhase)) chase.shakePhase = 0;

  const modeChanged = chase.lastCameraMode !== state.cameraMode || chase.lastVehicleStyle !== state.vehicleStyle;
  if (modeChanged) {
    chase.lastCameraMode = state.cameraMode;
    chase.lastVehicleStyle = state.vehicleStyle;
    chase.orbitYawDeg = 0;
    chase.orbitPitchDeg = 0;
    chase.orbitDistScale = 1;
    chase.orbitReturning = false;
    chase.orbitIdleSec = 0;
    chase.lookAheadYawDeg = 0;
  }

  // Gently auto-recenter camera behind the vehicle after ~1.6 s of active forward driving
  if (orbitDragging) {
    chase.orbitIdleSec = 0;
    chase.orbitReturning = false;
  } else if (
    !chase.orbitReturning &&
    state.cameraMode === 'chase' &&
    Math.abs(state.speed) > 2.2 &&
    (Math.abs(chase.orbitYawDeg) > 0.4 || Math.abs(chase.orbitPitchDeg) > 0.4)
  ) {
    chase.orbitIdleSec += dt;
    if (chase.orbitIdleSec >= 1.6) {
      const kAuto = reducedMotion ? 1 : 1 - Math.exp(-3.0 * dt);
      chase.orbitYawDeg += (0 - chase.orbitYawDeg) * kAuto;
      chase.orbitPitchDeg += (0 - chase.orbitPitchDeg) * kAuto;
      if (Math.abs(chase.orbitYawDeg) < 0.2 && Math.abs(chase.orbitPitchDeg) < 0.2) {
        chase.orbitYawDeg = 0;
        chase.orbitPitchDeg = 0;
      }
    }
  } else if (!orbitDragging && Math.abs(state.speed) <= 2.2) {
    chase.orbitIdleSec = 0;
  }

  if (chase.orbitReturning) {
    const k = reducedMotion ? 1 : 1 - Math.exp(-8 * dt);
    chase.orbitYawDeg += (0 - chase.orbitYawDeg) * k;
    chase.orbitPitchDeg += (0 - chase.orbitPitchDeg) * k;
    chase.orbitDistScale += (1 - chase.orbitDistScale) * k;
    if (
      Math.abs(chase.orbitYawDeg) < 0.15 &&
      Math.abs(chase.orbitPitchDeg) < 0.15 &&
      Math.abs(chase.orbitDistScale - 1) < 0.005
    ) {
      chase.orbitYawDeg = 0;
      chase.orbitPitchDeg = 0;
      chase.orbitDistScale = 1;
      chase.orbitReturning = false;
    }
  }

  const isBike = state.vehicleStyle === 'bike';
  const speedNorm = clamp(Math.abs(state.speed) / (isBike ? 22 : 30), 0, 1);
  const targetFov = reducedMotion ? 0 : (state.cameraMode === 'hood' ? (isBike ? 10 : 6) : 3 + speedNorm * 8.5);
  chase.fovOffset += (targetFov - chase.fovOffset) * (snap || modeChanged ? 1 : 1 - Math.exp(-6 * dt));

  const targetCamRoll = !reducedMotion && isBike && state.cameraMode === 'hood'
    ? clamp(state.leanDeg * 0.58, -10.5, 10.5)
    : 0;
  chase.rollDeg += (targetCamRoll - chase.rollDeg) * (snap || modeChanged ? 1 : 1 - Math.exp(-10 * dt));

  // Corner look-ahead swings the chase view gently into turns so upcoming streets & obstacles are clear
  const steerLookTarget = !reducedMotion && state.cameraMode === 'chase' && Math.abs(chase.orbitYawDeg) < 2 && state.speed > 1.2
    ? clamp((state.steerAngleRad * DEG) * 0.42 * clamp(state.speed / 12, 0.25, 1), -12, 12)
    : 0;
  chase.lookAheadYawDeg += (steerLookTarget - chase.lookAheadYawDeg) * (snap || modeChanged ? 1 : 1 - Math.exp(-5.5 * dt));

  // Damped impact camera shake (0 when reducedMotion)
  const impactShakeAmt = !reducedMotion && Number.isFinite(state.impactIntensity) && state.impactIntensity > 0.01
    ? state.impactIntensity * state.impactIntensity
    : 0;
  let shakeX = 0;
  let shakeY = 0;
  if (impactShakeAmt > 0.001) {
    chase.shakePhase = (chase.shakePhase + dt * 52) % (Math.PI * 200);
    shakeX = Math.sin(chase.shakePhase) * 0.14 * impactShakeAmt;
    shakeY = Math.cos(chase.shakePhase * 1.37) * 0.11 * impactShakeAmt;
  }

  const yawRad = (state.yawDeg + chase.orbitYawDeg + chase.lookAheadYawDeg * 0.45) * RAD;
  const lookYawRad = (state.yawDeg + chase.orbitYawDeg + chase.lookAheadYawDeg) * RAD;
  const carYawRad = state.yawDeg * RAD;
  const carFwdX = Math.sin(carYawRad);
  const carFwdZ = -Math.cos(carYawRad);

  const prevCamX = chase.x;
  const prevCamY = chase.y;
  const prevCamZ = chase.z;

  if (state.cameraMode === 'hood') {
    const fwdOff = isBike ? -0.02 : 1.12;
    const cadenceBob = !reducedMotion && isBike
      ? Math.sin(state.cadencePhase * 2) * 0.008 * clamp(Math.abs(state.speed) / 8, 0, 1)
      : 0;
    // Lean rider's eye laterally & vertically with the bike's lean arc so handlebars stay dead-center in corners (I2)
    const rightX = Math.cos(carYawRad);
    const rightZ = Math.sin(carYawRad);
    const bikeLeanRad = isBike ? (state.rollDeg + state.leanDeg) * RAD : 0;
    const leanLat = isBike ? 1.48 * Math.sin(bikeLeanRad) : 0;
    const eyeHeight = isBike ? 1.48 * Math.cos(bikeLeanRad) : 1.48;
    const suspY = reducedMotion ? 0 : (Number.isFinite(state.suspBounceM) ? state.suspBounceM * 0.55 : 0);
    const eyeX = state.x + (carFwdX * fwdOff + rightX * (leanLat + shakeX * 0.35)) * invSx;
    const eyeZ = state.z + (carFwdZ * fwdOff + rightZ * (leanLat + shakeX * 0.35)) * invSz;
    const eyeY = state.y + eyeHeight + cadenceBob + suspY + shakeY * 0.35 + Math.sin(state.pitchDeg * RAD) * (isBike ? 0.15 : 0.45);
    const lookPitchRad = clamp(state.pitchDeg * 0.65 - (isBike ? 4.0 : 2.0) + chase.orbitPitchDeg, -22, 36) * RAD;
    const cosP = Math.cos(lookPitchRad);
    chase.x = eyeX;
    chase.y = eyeY;
    chase.z = eyeZ;
    chase.lookX = eyeX + Math.sin(yawRad) * cosP * 28 * invSx;
    chase.lookY = eyeY + Math.sin(lookPitchRad) * 28;
    chase.lookZ = eyeZ - Math.cos(yawRad) * cosP * 28 * invSz;
    if (snap || modeChanged) {
      chase.vx = 0;
      chase.vy = 0;
      chase.vz = 0;
    } else {
      chase.vx = (chase.x - prevCamX) / dt;
      chase.vy = (chase.y - prevCamY) / dt;
      chase.vz = (chase.z - prevCamZ) / dt;
    }
    return;
  }

  const dist = ((isBike ? BIKE_CHASE_BACK_M : CHASE_BACK_M) + speedNorm * (isBike ? 0.85 : 1.55)) * chase.orbitDistScale;
  const elevRad = clamp((isBike ? 13.8 : 13.8) + chase.orbitPitchDeg, 4, 68) * RAD;
  const horizDist = Math.cos(elevRad) * dist;
  const vertOff = Math.sin(elevRad) * dist;

  const anchorX = state.x;
  const anchorY = state.y + (isBike ? 1.25 : 1.26);
  const anchorZ = state.z;
  const camRightX = Math.cos(yawRad);
  const camRightZ = Math.sin(yawRad);

  let desiredX = anchorX - Math.sin(yawRad) * horizDist * invSx + camRightX * shakeX * invSx;
  let desiredZ = anchorZ + Math.cos(yawRad) * horizDist * invSz + camRightZ * shakeX * invSz;
  let desiredY = Math.max(anchorY + vertOff + shakeY, safeGround(groundAt, desiredX, desiredZ) + 0.95);

  if (collider) {
    scratchFrom.x = anchorX;
    scratchFrom.y = anchorY;
    scratchFrom.z = anchorZ;
    scratchTo.x = desiredX;
    scratchTo.y = desiredY;
    scratchTo.z = desiredZ;
    const arm = collider.raycastSpringArm(scratchFrom, scratchTo, 0.55);
    if (arm.hit) {
      const t = Math.max(0.26, arm.t - 0.05);
      desiredX = anchorX + (desiredX - anchorX) * t;
      desiredY = anchorY + (desiredY - anchorY) * t;
      desiredZ = anchorZ + (desiredZ - anchorZ) * t;
    }
    desiredY = Math.max(desiredY, safeGround(groundAt, desiredX, desiredZ) + 0.95);
    scratchCamPos.x = desiredX;
    scratchCamPos.y = desiredY;
    scratchCamPos.z = desiredZ;
    if (collider.resolveSphere(scratchCamPos, 0.45).hit) {
      desiredX = scratchCamPos.x;
      desiredY = Math.max(scratchCamPos.y, safeGround(groundAt, scratchCamPos.x, scratchCamPos.z) + 0.95);
      desiredZ = scratchCamPos.z;
    }
  }

  const lookDist = isBike ? 13 : 16.5;
  const lookX = anchorX + Math.sin(lookYawRad) * lookDist * invSx + camRightX * (shakeX * 0.4) * invSx;
  const lookY = anchorY + 0.05 + shakeY * 0.4 + Math.sin(state.pitchDeg * RAD) * 4;
  const lookZ = anchorZ - Math.cos(lookYawRad) * lookDist * invSz + camRightZ * (shakeX * 0.4) * invSz;

  if (snap || modeChanged || reducedMotion) {
    chase.x = desiredX;
    chase.y = desiredY;
    chase.z = desiredZ;
    chase.lookX = lookX;
    chase.lookY = lookY;
    chase.lookZ = lookZ;
    chase.vx = 0;
    chase.vy = 0;
    chase.vz = 0;
    return;
  }

  const posAlpha = 1 - Math.exp(-10.5 * dt);
  const lookAlpha = 1 - Math.exp(-13.5 * dt);
  chase.x += (desiredX - chase.x) * posAlpha;
  chase.y += (desiredY - chase.y) * posAlpha;
  chase.z += (desiredZ - chase.z) * posAlpha;
  chase.lookX += (lookX - chase.lookX) * lookAlpha;
  chase.lookY += (lookY - chase.lookY) * lookAlpha;
  chase.lookZ += (lookZ - chase.lookZ) * lookAlpha;
  chase.vx = (chase.x - prevCamX) / dt;
  chase.vy = (chase.y - prevCamY) / dt;
  chase.vz = (chase.z - prevCamZ) / dt;
}

/* ---------- Sculpted KUAS Photography Club KPC Field Car Rig (lazy, 0 startup bytes) ---------- */

function paintPart(
  geo: THREE.BufferGeometry,
  rgb: readonly [number, number, number],
  tx = 0,
  ty = 0,
  tz = 0,
  rx = 0,
  ry = 0,
  rz = 0,
): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  if (rx || ry || rz) {
    const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, rz));
    g.applyMatrix4(m);
  }
  if (tx || ty || tz) g.translate(tx, ty, tz);
  const count = g.getAttribute('position').count;
  const cols = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    cols[i * 3 + 0] = rgb[0];
    cols[i * 3 + 1] = rgb[1];
    cols[i * 3 + 2] = rgb[2];
  }
  g.setAttribute('aColor', new THREE.BufferAttribute(cols, 3));
  return g;
}

function createCarBodyMaterial(env: Env): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { ...env },
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      ${SURFACE_WEATHER_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      void main() {
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        vec3 lit = shade(vColor, n, vWorld, sh);
        lit = applySurfaceRainWeather(lit, vColor, n, vWorld, sh, 0.0);
        // Subtle clearcoat sky reflection on painted bodywork & cabin windows
        vec3 toCam = cameraPosition - vWorld;
        vec3 vDir = toCam * inversesqrt(max(dot(toCam, toCam), 1e-6));
        float ndv = clamp(dot(n, vDir), 0.0, 1.0);
        float omv = 1.0 - ndv;
        float omv2 = omv * omv;
        float fres = 0.04 + 0.24 * omv2 * omv2;
        vec3 skyEnv = mix(uHorizon, uZenith, clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
        lit += skyEnv * (fres * (0.55 + 0.45 * sh) * mix(1.0, 0.35, uCity));
        vec3 col = applyHaze(lit, vec3(0.0), vWorld);
        col = applyValleyMist(col, vWorld);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

function createEmissiveLampMaterial(env: Env, initialColor: THREE.Color, initialGain = 1.0): {
  material: THREE.ShaderMaterial;
  uLampColor: { value: THREE.Color };
  uLampGain: { value: number };
} {
  const uLampColor = { value: initialColor };
  const uLampGain = { value: initialGain };
  const material = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uLampColor,
      uLampGain,
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${VALLEY_MIST_GLSL}
      uniform vec3 uLampColor;
      uniform float uLampGain;
      varying vec3 vWorld;
      void main() {
        vec3 emit = uLampColor * uLampGain;
        vec3 col = applyHaze(uLampColor * 0.25, emit, vWorld);
        col = applyValleyMistEmit(col, emit, vWorld);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  return { material, uLampColor, uLampGain };
}

function createHeadlightBeamMaterial(): {
  material: THREE.ShaderMaterial;
  uBeamAlpha: { value: number };
} {
  const uBeamAlpha = { value: 0 };
  const material = new THREE.ShaderMaterial({
    uniforms: { uBeamAlpha },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uBeamAlpha;
      varying vec2 vUv;
      void main() {
        // PlaneGeometry rotated -PI/2 around X maps vUv.y=0 near the lamp lens (+Z) and vUv.y=1 far ahead (-Z)
        float along = smoothstep(1.0, 0.08, vUv.y);
        float side = 1.0 - smoothstep(0.08, 0.5, abs(vUv.x - 0.5));
        float a = along * along * side * uBeamAlpha;
        gl_FragColor = vec4(vec3(1.0, 0.95, 0.84) * a, a);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  return { material, uBeamAlpha };
}

/**
 * Create the sculpted KUAS Photography Club KPC Field Car (Triton Teal & Crisp White SUV/van,
 * spinning & steering wheels, night headlights + soft ground light beams, brake lights & turn signals).
 */
export function createDriveCarRig(env: Env): DriveCarRig {
  const group = new THREE.Group();
  group.name = 'kuas-kpc-field-car';
  group.visible = false;

  const tiltNode = new THREE.Group();
  group.add(tiltNode);

  const carRoot = new THREE.Group();
  carRoot.name = 'kpc-car-root';
  tiltNode.add(carRoot);

  // Linear sRGB palette matching KUAS Photography Club Triton Teal livery
  const BODY_WHITE: readonly [number, number, number] = [0.76, 0.80, 0.82];
  const TEAL_DEEP: readonly [number, number, number] = [0.024, 0.068, 0.082];
  const TEAL_STRIPE: readonly [number, number, number] = [0.14, 0.52, 0.57];
  const GLASS_DARK: readonly [number, number, number] = [0.025, 0.036, 0.052];
  const BUMPER_DARK: readonly [number, number, number] = [0.045, 0.048, 0.055];
  const RACK_METAL: readonly [number, number, number] = [0.18, 0.20, 0.22];
  const TIRE_BLACK: readonly [number, number, number] = [0.032, 0.034, 0.038];
  const RIM_ALLOY: readonly [number, number, number] = [0.48, 0.52, 0.55];
  const BRASS_BELL: readonly [number, number, number] = [0.64, 0.46, 0.11];
  const JACKET_NAVY: readonly [number, number, number] = [0.055, 0.085, 0.13];
  const HELMET_MATTE: readonly [number, number, number] = [0.34, 0.38, 0.38]; // matte stone (never blooms in sun)

  const bodyParts: THREE.BufferGeometry[] = [];
  const addBox = (
    w: number,
    h: number,
    d: number,
    rgb: readonly [number, number, number],
    tx = 0,
    ty = 0,
    tz = 0,
    rx = 0,
    ry = 0,
    rz = 0,
  ) => {
    const g = new THREE.BoxGeometry(w, h, d);
    bodyParts.push(paintPart(g, rgb, tx, ty, tz, rx, ry, rz));
    g.dispose();
  };

  // Lower dark bumper & wheel-arch sill skirt (car faces local -Z)
  addBox(1.80, 0.28, 4.18, BUMPER_DARK, 0, 0.40, 0);
  // Lower Triton Deep Teal body belt
  addBox(1.78, 0.44, 4.06, TEAL_DEEP, 0, 0.72, 0.02);
  // Triton Teal signature side accent ribbon
  addBox(1.81, 0.11, 3.88, TEAL_STRIPE, 0, 0.94, 0.04);
  // Front hood / bonnet (crisp white with slight forward taper)
  addBox(1.68, 0.26, 1.32, BODY_WHITE, 0, 1.04, -1.28, 0.06, 0, 0);
  // Main crisp white cabin upper shell
  addBox(1.64, 0.62, 2.38, BODY_WHITE, 0, 1.34, 0.32);
  // Windshield & rear/side tinted glass wrap
  addBox(1.56, 0.44, 0.14, GLASS_DARK, 0, 1.34, -0.84, -0.42, 0, 0);
  addBox(1.68, 0.38, 2.12, GLASS_DARK, 0, 1.36, 0.36);
  // Side mirrors
  addBox(0.18, 0.12, 0.14, TEAL_DEEP, -0.96, 1.12, -0.68);
  addBox(0.18, 0.12, 0.14, TEAL_DEEP, 0.96, 1.12, -0.68);
  // Roof camera equipment rack & compact Pelican photo gear case
  addBox(1.36, 0.06, 1.88, RACK_METAL, 0, 1.70, 0.34);
  addBox(0.76, 0.18, 0.56, TEAL_DEEP, -0.22, 1.80, 0.62);
  addBox(0.12, 0.10, 1.15, RACK_METAL, 0.44, 1.76, 0.30); // tripod tube on roof rack!
  // Front radiator grille & rear bumper detail (visible from chase cam)
  addBox(1.06, 0.24, 0.08, BUMPER_DARK, 0, 0.72, -2.04);
  addBox(1.42, 0.36, 0.08, GLASS_DARK, 0, 1.36, 1.54); // rear tailgate glass
  addBox(1.48, 0.09, 0.08, TEAL_STRIPE, 0, 1.02, 2.04); // rear Triton Teal badge bar
  addBox(0.42, 0.16, 0.06, BODY_WHITE, 0, 0.64, 2.07); // rear license plate
  addBox(1.56, 0.10, 0.16, TEAL_DEEP, 0, 1.66, 1.52); // subtle rear roof spoiler

  const mergedBody = mergeGeometries(bodyParts, false);
  for (const p of bodyParts) p.dispose();
  const bodyMat = createCarBodyMaterial(env);
  const bodyMesh = new THREE.Mesh(mergedBody, bodyMat);
  bodyMesh.name = 'kpc-car-body';
  bodyMesh.layers.enable(SHADOW_LAYER);
  carRoot.add(bodyMesh);

  // Soft elliptical contact shadow disc beneath chassis so the car sits grounded on daylight roads
  const shadowDiscGeo = new THREE.PlaneGeometry(2.35, 4.75);
  shadowDiscGeo.rotateX(-Math.PI * 0.5);
  const shadowDiscMat = new THREE.ShaderMaterial({
    uniforms: { uCity: env.uCity },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uCity;
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * 2.0;
        float r = length(p);
        float a = (1.0 - smoothstep(0.32, 1.0, r)) * mix(0.52, 0.34, uCity);
        gl_FragColor = vec4(vec3(0.015, 0.02, 0.03), a);
      }
    `,
    transparent: true,
    depthWrite: false,
  });
  const shadowDiscMesh = new THREE.Mesh(shadowDiscGeo, shadowDiscMat);
  shadowDiscMesh.position.set(0, 0.04, 0.02);
  shadowDiscMesh.renderOrder = 1;
  carRoot.add(shadowDiscMesh);

  // 4 Wheels (front pair steer via pivot; all 4 roll smoothly)
  const wheelTireGeo = new THREE.CylinderGeometry(WHEEL_RADIUS_M, WHEEL_RADIUS_M, 0.24, 16);
  const wheelRimGeo = new THREE.CylinderGeometry(WHEEL_RADIUS_M * 0.58, WHEEL_RADIUS_M * 0.58, 0.26, 10);
  const wheelHubGeo = new THREE.BoxGeometry(0.12, 0.28, 0.42);
  const wParts = [
    paintPart(wheelTireGeo, TIRE_BLACK, 0, 0, 0, 0, 0, Math.PI * 0.5),
    paintPart(wheelRimGeo, RIM_ALLOY, 0, 0, 0, 0, 0, Math.PI * 0.5),
    paintPart(wheelHubGeo, TEAL_STRIPE, 0, 0, 0, 0, 0, Math.PI * 0.5),
  ];
  wheelTireGeo.dispose();
  wheelRimGeo.dispose();
  wheelHubGeo.dispose();
  const mergedWheel = mergeGeometries(wParts, false);
  for (const p of wParts) p.dispose();

  const frontPivots: THREE.Group[] = [];
  const wheelSpinMeshes: THREE.Mesh[] = [];
  const wheelCoords: readonly [number, number, number, boolean][] = [
    [-0.86, WHEEL_RADIUS_M, -1.32, true],
    [0.86, WHEEL_RADIUS_M, -1.32, true],
    [-0.86, WHEEL_RADIUS_M, 1.33, false],
    [0.86, WHEEL_RADIUS_M, 1.33, false],
  ];
  for (const [wx, wy, wz, isFront] of wheelCoords) {
    const pivot = new THREE.Group();
    pivot.position.set(wx, wy, wz);
    const wMesh = new THREE.Mesh(mergedWheel, bodyMat);
    wMesh.layers.enable(SHADOW_LAYER);
    pivot.add(wMesh);
    carRoot.add(pivot);
    wheelSpinMeshes.push(wMesh);
    if (isFront) frontPivots.push(pivot);
  }

  // Headlight lenses & soft additive street projection cones
  const lampGeo = new THREE.BoxGeometry(0.32, 0.14, 0.08);
  const headLamp = createEmissiveLampMaterial(env, new THREE.Color(1.0, 0.96, 0.85), 0.35);
  const hlLeft = new THREE.Mesh(lampGeo, headLamp.material);
  hlLeft.position.set(-0.66, 0.78, -2.04);
  const hlRight = new THREE.Mesh(lampGeo, headLamp.material);
  hlRight.position.set(0.66, 0.78, -2.04);
  carRoot.add(hlLeft, hlRight);

  const beamGeo = new THREE.PlaneGeometry(3.4, 22.0);
  beamGeo.rotateX(-Math.PI * 0.5);
  const beamMat = createHeadlightBeamMaterial();
  const beamLeft = new THREE.Mesh(beamGeo, beamMat.material);
  beamLeft.position.set(-0.78, 0.30, -12.6);
  beamLeft.rotation.y = 0.06;
  beamLeft.renderOrder = 2;
  const beamRight = new THREE.Mesh(beamGeo, beamMat.material);
  beamRight.position.set(0.78, 0.30, -12.6);
  beamRight.rotation.y = -0.06;
  beamRight.renderOrder = 2;
  carRoot.add(beamLeft, beamRight);

  // Rear red tail / brake lights
  const tailLamp = createEmissiveLampMaterial(env, new THREE.Color(1.0, 0.08, 0.04), 0.4);
  const tlLeft = new THREE.Mesh(lampGeo, tailLamp.material);
  tlLeft.position.set(-0.68, 0.82, 2.06);
  const tlRight = new THREE.Mesh(lampGeo, tailLamp.material);
  tlRight.position.set(0.68, 0.82, 2.06);
  carRoot.add(tlLeft, tlRight);

  // Corner amber turn indicators (left & right)
  const signalGeo = new THREE.BoxGeometry(0.14, 0.12, 0.10);
  const sigLeft = createEmissiveLampMaterial(env, new THREE.Color(1.0, 0.56, 0.04), 0.1);
  const sigRight = createEmissiveLampMaterial(env, new THREE.Color(1.0, 0.56, 0.04), 0.1);
  const slFront = new THREE.Mesh(signalGeo, sigLeft.material);
  slFront.position.set(-0.84, 0.78, -2.02);
  const slRear = new THREE.Mesh(signalGeo, sigLeft.material);
  slRear.position.set(-0.84, 0.82, 2.04);
  const srFront = new THREE.Mesh(signalGeo, sigRight.material);
  srFront.position.set(0.84, 0.78, -2.02);
  const srRear = new THREE.Mesh(signalGeo, sigRight.material);
  srRear.position.set(0.84, 0.82, 2.04);
  carRoot.add(slFront, slRear, srFront, srRear);

  /* ---- Sculpted KUAS Street-Bike + zurich-live 1st-Person Handlebar Cockpit ---- */
  const bikeRoot = new THREE.Group();
  bikeRoot.name = 'kpc-street-bike-root';
  bikeRoot.visible = false;
  tiltNode.add(bikeRoot);

  const bikeFrameParts: THREE.BufferGeometry[] = [];
  const addBikeBox = (
    target: THREE.BufferGeometry[],
    w: number,
    h: number,
    d: number,
    rgb: readonly [number, number, number],
    tx = 0,
    ty = 0,
    tz = 0,
    rx = 0,
    ry = 0,
    rz = 0,
  ) => {
    const g = new THREE.BoxGeometry(w, h, d);
    target.push(paintPart(g, rgb, tx, ty, tz, rx, ry, rz));
    g.dispose();
  };
  const addBikeCyl = (
    target: THREE.BufferGeometry[],
    rt: number,
    rb: number,
    h: number,
    segs: number,
    rgb: readonly [number, number, number],
    tx = 0,
    ty = 0,
    tz = 0,
    rx = 0,
    ry = 0,
    rz = 0,
  ) => {
    const g = new THREE.CylinderGeometry(rt, rb, h, segs);
    target.push(paintPart(g, rgb, tx, ty, tz, rx, ry, rz));
    g.dispose();
  };

  // Sculpted Triton Teal urban street-bike chassis (faces local -Z; wheelbase 1.48 m)
  addBikeBox(bikeFrameParts, 0.24, 0.28, 0.76, TEAL_STRIPE, 0, 0.82, -0.22, -0.14, 0, 0); // teardrop tank
  addBikeBox(bikeFrameParts, 0.26, 0.16, 0.62, TEAL_DEEP, 0, 0.77, 0.34, 0.05, 0, 0); // saddle
  addBikeBox(bikeFrameParts, 0.16, 0.36, 0.56, BUMPER_DARK, 0, 0.48, -0.04); // compact e-drive / engine block
  addBikeBox(bikeFrameParts, 0.08, 0.08, 0.72, RACK_METAL, -0.09, 0.38, 0.38); // left swingarm
  addBikeBox(bikeFrameParts, 0.08, 0.08, 0.72, RACK_METAL, 0.09, 0.38, 0.38); // right swingarm
  addBikeBox(bikeFrameParts, 0.14, 0.06, 0.48, TEAL_DEEP, 0, 0.68, 0.66, 0.22, 0, 0); // rear fender
  addBikeBox(bikeFrameParts, 0.18, 0.14, 0.26, TEAL_DEEP, 0.20, 0.64, 0.48); // camera sling saddlebag!

  const mergedBikeBody = mergeGeometries(bikeFrameParts, false);
  for (const p of bikeFrameParts) p.dispose();
  const bikeBodyMesh = new THREE.Mesh(mergedBikeBody, bodyMat);
  bikeBodyMesh.name = 'kpc-bike-body';
  bikeBodyMesh.layers.enable(SHADOW_LAYER);
  bikeRoot.add(bikeBodyMesh);

  // Rider silhouette (visible in 3rd-person chase, hidden in 1st-person hood view)
  const riderParts: THREE.BufferGeometry[] = [];
  addBikeBox(riderParts, 0.38, 0.52, 0.24, JACKET_NAVY, 0, 1.16, 0.16, 0.24, 0, 0); // rider torso leaning slightly forward
  addBikeBox(riderParts, 0.28, 0.16, 0.28, TEAL_DEEP, 0, 0.88, 0.24); // seated hips
  addBikeBox(riderParts, 0.11, 0.42, 0.13, BUMPER_DARK, -0.14, 0.66, 0.12, -0.45, 0, 0); // left leg
  addBikeBox(riderParts, 0.11, 0.42, 0.13, BUMPER_DARK, 0.14, 0.66, 0.12, -0.45, 0, 0); // right leg
  addBikeBox(riderParts, 0.09, 0.46, 0.09, JACKET_NAVY, -0.22, 1.18, -0.18, 1.05, 0.18, 0); // left arm reaching handlebar
  addBikeBox(riderParts, 0.09, 0.46, 0.09, JACKET_NAVY, 0.22, 1.18, -0.18, 1.05, -0.18, 0); // right arm reaching handlebar
  addBikeCyl(riderParts, 0.125, 0.13, 0.22, 12, HELMET_MATTE, 0, 1.54, 0.04, 0.12, 0, 0); // matte retro helmet
  addBikeBox(riderParts, 0.06, 0.05, 0.20, TEAL_STRIPE, 0, 1.63, 0.04, 0.12, 0, 0); // Triton Teal helmet stripe
  addBikeBox(riderParts, 0.22, 0.07, 0.10, GLASS_DARK, 0, 1.53, -0.06); // helmet visor
  const mergedRider = mergeGeometries(riderParts, false);
  for (const p of riderParts) p.dispose();
  const bikeRiderMesh = new THREE.Mesh(mergedRider, bodyMat);
  bikeRiderMesh.name = 'kpc-bike-rider';
  bikeRiderMesh.layers.enable(SHADOW_LAYER);
  bikeRoot.add(bikeRiderMesh);

  // Bike slender wheels (front steers with fork; both spin smoothly)
  const bTireGeo = new THREE.CylinderGeometry(BIKE_WHEEL_RADIUS_M, BIKE_WHEEL_RADIUS_M, 0.12, 18);
  const bRimGeo = new THREE.CylinderGeometry(BIKE_WHEEL_RADIUS_M * 0.66, BIKE_WHEEL_RADIUS_M * 0.66, 0.13, 12);
  const bSpokeGeo = new THREE.BoxGeometry(0.05, 0.14, 0.50);
  const bWheelParts = [
    paintPart(bTireGeo, TIRE_BLACK, 0, 0, 0, 0, 0, Math.PI * 0.5),
    paintPart(bRimGeo, RIM_ALLOY, 0, 0, 0, 0, 0, Math.PI * 0.5),
    paintPart(bSpokeGeo, TEAL_STRIPE, 0, 0, 0, 0, 0, Math.PI * 0.5),
  ];
  bTireGeo.dispose();
  bRimGeo.dispose();
  bSpokeGeo.dispose();
  const mergedBikeWheel = mergeGeometries(bWheelParts, false);
  for (const p of bWheelParts) p.dispose();

  const bikeRearWheel = new THREE.Mesh(mergedBikeWheel, bodyMat);
  bikeRearWheel.position.set(0, BIKE_WHEEL_RADIUS_M, 0.72);
  bikeRearWheel.layers.enable(SHADOW_LAYER);
  bikeRoot.add(bikeRearWheel);

  // Steering head pivot: holds front fork, front wheel, handlebars, mirrors, brass bell & live speedo!
  const bikeSteerPivot = new THREE.Group();
  bikeSteerPivot.position.set(0, 1.18, -0.56);
  bikeRoot.add(bikeSteerPivot);

  const forkParts: THREE.BufferGeometry[] = [];
  // Fork legs down to front axle (relative to pivot at y=1.18, z=-0.56 -> axle at y=0.33, z=-0.76 -> dy=-0.85, dz=-0.20)
  addBikeCyl(forkParts, 0.024, 0.022, 0.88, 8, RIM_ALLOY, -0.09, -0.42, -0.10, 0.22, 0, 0);
  addBikeCyl(forkParts, 0.024, 0.022, 0.88, 8, RIM_ALLOY, 0.09, -0.42, -0.10, 0.22, 0, 0);
  // Chrome stem & swept urban handlebar (positioned right at lower edge of 1st-person rider view!)
  addBikeCyl(forkParts, 0.022, 0.026, 0.14, 10, RIM_ALLOY, 0, -0.02, 0.02, 0.18, 0, 0);
  addBikeCyl(forkParts, 0.015, 0.015, 0.64, 10, BUMPER_DARK, 0, 0.04, 0.0, 0, 0, Math.PI * 0.5); // main crossbar
  // Cushioned Triton-accent grips + brake levers
  addBikeCyl(forkParts, 0.021, 0.021, 0.13, 10, TEAL_DEEP, -0.27, 0.04, 0.01, 0, 0.12, Math.PI * 0.5);
  addBikeCyl(forkParts, 0.021, 0.021, 0.13, 10, TEAL_DEEP, 0.27, 0.04, 0.01, 0, -0.12, Math.PI * 0.5);
  addBikeBox(forkParts, 0.09, 0.012, 0.022, RIM_ALLOY, -0.21, 0.028, -0.045, 0, 0.22, 0);
  addBikeBox(forkParts, 0.09, 0.012, 0.022, RIM_ALLOY, 0.21, 0.028, -0.045, 0, -0.22, 0);
  // Sleek left & right mirrors with dark reflective glass face inside thin chrome rim (wider framing, V3)
  addBikeCyl(forkParts, 0.006, 0.006, 0.095, 6, RIM_ALLOY, -0.24, 0.085, -0.02, 0, 0, 0.32);
  addBikeCyl(forkParts, 0.006, 0.006, 0.095, 6, RIM_ALLOY, 0.24, 0.085, -0.02, 0, 0, -0.32);
  addBikeCyl(forkParts, 0.029, 0.029, 0.009, 14, RIM_ALLOY, -0.275, 0.132, -0.026, Math.PI * 0.5, 0.24, 0);
  addBikeCyl(forkParts, 0.029, 0.029, 0.009, 14, RIM_ALLOY, 0.275, 0.132, -0.026, Math.PI * 0.5, -0.24, 0);
  addBikeCyl(forkParts, 0.024, 0.024, 0.004, 14, GLASS_DARK, -0.273, 0.132, -0.021, Math.PI * 0.5, 0.24, 0);
  addBikeCyl(forkParts, 0.024, 0.024, 0.004, 14, GLASS_DARK, 0.273, 0.132, -0.021, Math.PI * 0.5, -0.24, 0);
  // Elevated stem mount + matte bezel so live digital speedometer sits cleanly ABOVE the HUD badge pill (V1)
  addBikeCyl(forkParts, 0.010, 0.012, 0.068, 8, BUMPER_DARK, 0, 0.078, -0.018, 0.12, 0, 0);
  addBikeBox(forkParts, 0.152, 0.082, 0.022, BUMPER_DARK, 0, 0.124, -0.024, -0.48, 0, 0);
  // Round retro headlight housing on front fork
  addBikeCyl(forkParts, 0.075, 0.065, 0.10, 12, BUMPER_DARK, 0, -0.22, -0.14, Math.PI * 0.5, 0, 0);

  const mergedBikeFork = mergeGeometries(forkParts, false);
  for (const p of forkParts) p.dispose();
  const bikeForkMesh = new THREE.Mesh(mergedBikeFork, bodyMat);
  bikeForkMesh.name = 'kpc-bike-handlebar';
  bikeForkMesh.layers.enable(SHADOW_LAYER);
  bikeSteerPivot.add(bikeForkMesh);

  // Brass handlebar bell (sleeker proportions + striker tab; jiggles when rung!)
  const bellDomeGeo = new THREE.CylinderGeometry(0.018, 0.022, 0.018, 12);
  const bikeBellGeo = paintPart(bellDomeGeo, BRASS_BELL, 0, 0, 0);
  bellDomeGeo.dispose();
  const bikeBellMesh = new THREE.Mesh(bikeBellGeo, bodyMat);
  bikeBellMesh.name = 'kpc-bike-bell';
  bikeBellMesh.position.set(-0.145, 0.064, 0.0);
  bikeSteerPivot.add(bikeBellMesh);

  // Live digital bar-computer display (128x64 canvas updated ONLY when km/h or status changes; bloom-safe!)
  const speedoCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
  let speedoCtx: CanvasRenderingContext2D | null = null;
  if (speedoCanvas) {
    speedoCanvas.width = 128;
    speedoCanvas.height = 64;
    speedoCtx = speedoCanvas.getContext('2d');
  }
  const speedoTex = speedoCanvas ? new THREE.CanvasTexture(speedoCanvas) : null;
  if (speedoTex) {
    speedoTex.minFilter = THREE.LinearFilter;
    speedoTex.magFilter = THREE.LinearFilter;
    speedoTex.colorSpace = THREE.SRGBColorSpace;
  }
  const speedoScreenGeo = new THREE.PlaneGeometry(0.136, 0.068);
  const speedoScreenMat = new THREE.MeshBasicMaterial({
    ...(speedoTex ? { map: speedoTex } : {}),
    color: new THREE.Color(0.76, 0.80, 0.82), // strictly below bloom threshold (even under AgX)
  });
  const speedoScreenMesh = new THREE.Mesh(speedoScreenGeo, speedoScreenMat);
  speedoScreenMesh.name = 'kpc-bike-speedo';
  speedoScreenMesh.position.set(0, 0.130, -0.0124);
  speedoScreenMesh.rotation.x = -0.48;
  bikeSteerPivot.add(speedoScreenMesh);

  let lastSpeedoKey = '';
  const updateSpeedoCanvas = (kmh: number, autopilot: boolean, redLight: boolean) => {
    if (!speedoCtx || !speedoTex) return;
    const key = `${kmh}:${autopilot ? 1 : 0}:${redLight ? 1 : 0}`;
    if (key === lastSpeedoKey) return;
    lastSpeedoKey = key;
    speedoCtx.fillStyle = '#0c181e';
    speedoCtx.fillRect(0, 0, 128, 64);
    speedoCtx.strokeStyle = autopilot ? '#5cc4cf' : '#2a4a54';
    speedoCtx.lineWidth = 3;
    speedoCtx.strokeRect(2, 2, 124, 60);
    speedoCtx.fillStyle = '#f1f7f8';
    speedoCtx.font = 'bold 30px system-ui, -apple-system, sans-serif';
    speedoCtx.textAlign = 'right';
    speedoCtx.textBaseline = 'middle';
    speedoCtx.fillText(String(kmh), 78, 34);
    speedoCtx.fillStyle = '#7ec8d0';
    speedoCtx.font = 'bold 12px system-ui, -apple-system, sans-serif';
    speedoCtx.textAlign = 'left';
    speedoCtx.fillText('km/h', 82, 39);
    speedoCtx.fillStyle = redLight ? '#f87171' : autopilot ? '#5eead4' : '#94a3b8';
    speedoCtx.font = 'bold 10px system-ui, -apple-system, sans-serif';
    speedoCtx.textAlign = 'left';
    speedoCtx.fillText(redLight ? 'STOP · SIGNAL' : autopilot ? 'AUTO · KYOTO' : 'BIKE · FREE', 10, 14);
    speedoTex.needsUpdate = true;
  };
  updateSpeedoCanvas(0, false, false);

  const bikeFrontWheel = new THREE.Mesh(mergedBikeWheel, bodyMat);
  bikeFrontWheel.position.set(0, BIKE_WHEEL_RADIUS_M - 1.18, -0.20);
  bikeFrontWheel.layers.enable(SHADOW_LAYER);
  bikeSteerPivot.add(bikeFrontWheel);

  const bikeHeadLensGeo = new THREE.CylinderGeometry(0.058, 0.058, 0.02, 12);
  bikeHeadLensGeo.rotateX(Math.PI * 0.5);
  const bikeHeadLens = new THREE.Mesh(bikeHeadLensGeo, headLamp.material);
  bikeHeadLens.position.set(0, -0.22, -0.195);
  bikeSteerPivot.add(bikeHeadLens);

  const bikeTailLensGeo = new THREE.BoxGeometry(0.10, 0.06, 0.04);
  const bikeTailLens = new THREE.Mesh(bikeTailLensGeo, tailLamp.material);
  bikeTailLens.position.set(0, 0.72, 0.88);
  bikeRoot.add(bikeTailLens);

  const bikeBeamMesh = new THREE.Mesh(beamGeo, beamMat.material);
  bikeBeamMesh.position.set(0, 0.24, -10.8);
  bikeBeamMesh.scale.set(0.55, 1, 0.78);
  bikeBeamMesh.renderOrder = 2;
  bikeRoot.add(bikeBeamMesh);

  // Attach contact shadow to `group` (outside `tiltNode`) so it stays flat on asphalt at 16° lean (M5)
  const bikeShadowGeo = new THREE.PlaneGeometry(0.95, 2.35);
  bikeShadowGeo.rotateX(-Math.PI * 0.5);
  const bikeShadowMesh = new THREE.Mesh(bikeShadowGeo, shadowDiscMat);
  bikeShadowMesh.position.set(0, 0.035, 0.02);
  bikeShadowMesh.renderOrder = 1;
  bikeShadowMesh.visible = false;
  group.add(bikeShadowMesh);

  let blinkClock = 0;

  return {
    group,
    setVisible(visible: boolean) {
      group.visible = visible;
    },
    update(state: DriveCarState, dt: number, reducedMotion: boolean, _scaleX = 1, _scaleZ = 1) {
      // Group sits directly in true-metric render space (matching catRig): keep uniform (1,1,1) scale!
      group.scale.set(1, 1, 1);

      const isBike = state.vehicleStyle === 'bike';
      carRoot.visible = !isBike;
      bikeRoot.visible = isBike;
      bikeShadowMesh.visible = isBike;

      // Rotate vehicle to yawDeg (local -Z forward -> rotation.y = -yawDeg * RAD)
      // Combine terrain slope pitch/roll with spring-damper suspension & Street-Bike cornering lean
      group.rotation.set(0, -state.yawDeg * RAD, 0);
      const suspPitch = !reducedMotion && Number.isFinite(state.suspPitchDeg) ? state.suspPitchDeg : 0;
      const suspRoll = !reducedMotion && !isBike && Number.isFinite(state.suspRollDeg) ? state.suspRollDeg : 0;
      const suspBounce = !reducedMotion && Number.isFinite(state.suspBounceM) ? state.suspBounceM : 0;
      const totalPitchDeg = state.pitchDeg + suspPitch;
      const totalRollDeg = state.rollDeg + (isBike ? state.leanDeg : suspRoll);
      tiltNode.rotation.set(totalPitchDeg * RAD, 0, -totalRollDeg * RAD);
      tiltNode.position.y = suspBounce;

      if (isBike) {
        bikeRiderMesh.visible = state.cameraMode !== 'hood';
        bikeSteerPivot.rotation.y = -state.steerAngleRad * 0.92;
        bikeFrontWheel.rotation.x = -state.wheelSpinRad;
        bikeRearWheel.rotation.x = -state.wheelSpinRad;
        const bellJiggle = !reducedMotion && state.bellRingAnim > 0.01
          ? Math.sin(state.bellRingAnim * Math.PI * 10) * 0.24 * state.bellRingAnim
          : 0;
        bikeBellMesh.rotation.z = bellJiggle;
        const kmh = Math.round(Math.abs(state.speed) * 3.6);
        updateSpeedoCanvas(kmh, state.autopilotOn, state.atRedLight);
        // Scale display brightness below night bloom threshold when dark
        const dispBright = 0.78 - 0.56 * clamp(env.uCity.value, 0, 1);
        speedoScreenMat.color.setRGB(dispBright, dispBright * 1.03, dispBright * 1.05);
      } else {
        bodyMesh.visible = true;
        for (let i = 0; i < frontPivots.length; i++) {
          frontPivots[i].rotation.y = -state.steerAngleRad;
        }
        for (let i = 0; i < wheelSpinMeshes.length; i++) {
          wheelSpinMeshes[i].rotation.x = -state.wheelSpinRad;
        }
      }

      // Dynamic headlights & street beam intensity
      const lit = state.headlightsLit;
      headLamp.uLampGain.value = lit ? 2.4 : 0.3;
      const nightAmt = clamp(env.uCity.value, 0, 1);
      const showBeam = lit && nightAmt > 0.08;
      beamLeft.visible = !isBike && showBeam;
      beamRight.visible = !isBike && showBeam;
      bikeBeamMesh.visible = isBike && showBeam;
      beamMat.uBeamAlpha.value = showBeam ? 0.38 * (0.4 + 0.6 * nightAmt) : 0;

      // Tail / brake lights brighten crisply on braking or reversing
      tailLamp.uLampGain.value = state.braking ? 2.6 : lit ? 1.15 : 0.25;

      // Blinking amber turn signals when steering into a turn
      blinkClock += Math.max(0, dt);
      const blinkOn = reducedMotion ? true : Math.floor(blinkClock * 2.6) % 2 === 0;
      sigLeft.uLampGain.value = state.turnSignal < 0 && blinkOn ? 2.0 : 0.08;
      sigRight.uLampGain.value = state.turnSignal > 0 && blinkOn ? 2.0 : 0.08;
    },
    dispose() {
      group.removeFromParent();
      mergedBody.dispose();
      mergedWheel.dispose();
      mergedBikeBody.dispose();
      mergedRider.dispose();
      mergedBikeWheel.dispose();
      mergedBikeFork.dispose();
      bikeBellGeo.dispose();
      speedoScreenGeo.dispose();
      speedoScreenMat.dispose();
      speedoTex?.dispose();
      if (speedoCanvas) {
        speedoCanvas.width = 0;
        speedoCanvas.height = 0;
      }
      bikeHeadLensGeo.dispose();
      bikeTailLensGeo.dispose();
      bikeShadowGeo.dispose();
      shadowDiscGeo.dispose();
      lampGeo.dispose();
      beamGeo.dispose();
      signalGeo.dispose();
      bodyMat.dispose();
      shadowDiscMat.dispose();
      headLamp.material.dispose();
      tailLamp.material.dispose();
      sigLeft.material.dispose();
      sigRight.material.dispose();
      beamMat.material.dispose();
    },
  };
}
