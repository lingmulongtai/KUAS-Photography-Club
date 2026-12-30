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
const CAR_COLLIDER_RADIUS_M = 1.18;
const BIKE_COLLIDER_RADIUS_M = 0.65;
const MAX_STEER_RAD = 31 * RAD;
const CHASE_BACK_M = 8.2;
const BIKE_CHASE_BACK_M = 4.9;
const CHASE_HEIGHT_M = 2.55;
const SHADOW_LAYER = 1;

const scratchProbe = { x: 0, y: 0, z: 0 };
const scratchFrom = { x: 0, y: 0, z: 0 };
const scratchTo = { x: 0, y: 0, z: 0 };
const scratchCamPos = { x: 0, y: 0, z: 0 };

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
): { x: number; y: number; z: number; yawDeg: number } {
  const invSx = 1 / Math.max(0.25, scaleX);
  const invSz = 1 / Math.max(0.25, scaleZ);
  const normYaw = ((yawDeg % 360) + 360) % 360;
  const y0 = safeGround(groundAt, x, z);
  if (!collider) return { x, y: y0, z, yawDeg: normYaw };

  const radii = [0, 5, 10, 16, 24, 34, 46, 62];
  let best: { x: number; y: number; z: number; yawDeg: number; score: number } | null = null;

  for (let rIdx = 0; rIdx < radii.length; rIdx++) {
    const r = radii[rIdx];
    const dirs = r === 0 ? 1 : 12;
    for (let k = 0; k < dirs; k++) {
      const ang = (k * Math.PI * 2) / dirs;
      const cx = x + Math.sin(ang) * r * invSx;
      const cz = z - Math.cos(ang) * r * invSz;
      const cy = safeGround(groundAt, cx, cz);
      if (collider.resolveSphere({ x: cx, y: cy + 0.95, z: cz }, 1.45).hit) continue;
      if (collider.resolveSphere({ x: cx, y: cy + 2.1, z: cz }, 1.25).hit) continue;

      let sight = measureRoadSightline(cx, cy, cz, normYaw, collider, 22, scaleX, scaleZ);
      let chosenYaw = normYaw;
      if (sight < 10) {
        for (let d = 0; d < 8; d++) {
          const testYaw = (normYaw + d * 45) % 360;
          const testSight = measureRoadSightline(cx, cy, cz, testYaw, collider, 22, scaleX, scaleZ);
          if (testSight > sight + 0.5) {
            sight = testSight;
            chosenYaw = testYaw;
          }
        }
      }
      const backSight = measureRoadSightline(cx, cy, cz, (chosenYaw + 180) % 360, collider, 6.5, scaleX, scaleZ);
      const score = sight + backSight * 1.4 - r * 0.14;
      if (!best || score > best.score) {
        best = { x: cx, y: cy, z: cz, yawDeg: chosenYaw, score };
      }
      if (sight >= 18 && backSight >= 5.5 && r <= 16) {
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
): DriveCarState {
  const bx = clamp(pos.x, bounds[0] + 100, bounds[2] - 100);
  const bz = clamp(pos.z, bounds[1] + 100, bounds[3] - 100);
  const spot = findClearDriveSpot(bx, bz, yawDeg, groundAt, collider, scaleX, scaleZ);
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
    lastCameraMode: state.cameraMode,
    lastVehicleStyle: state.vehicleStyle,
  };
  stepDriveChaseCamera(chase, state, 0.016, groundAt, true, collider, scaleX, scaleZ, true);
  return chase;
}

/**
 * Step Ackermann ground driving physics, terrain slope pitch/roll hugging,
 * automatic/manual cruise & headlights, and smooth building collider deflection.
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
  const colliderRadius = isBike ? BIKE_COLLIDER_RADIUS_M : CAR_COLLIDER_RADIUS_M;

  const mult = clamp(input.speedMult ?? 1.0, 0.5, 3.0);
  const maxFwdSpeed = (input.boost ? (isBike ? 26 : 34) : (isBike ? 17.5 : 21)) * Math.min(2.1, 0.6 + mult * 0.5);
  const cruiseSpeed = (isBike ? 8.6 : 13.8) * Math.min(1.8, 0.65 + mult * 0.4);
  const maxRevSpeed = isBike ? 3.2 : 8.0;

  let throttle = clamp(Number.isFinite(input.throttle) ? input.throttle : 0, -1, 1);
  const steerIn = clamp(Number.isFinite(input.steer) ? input.steer : 0, -1, 1);
  state.atRedLight = false;

  // Manual brake cancels auto-cruise
  if (input.brake || throttle < -0.15) {
    state.cruiseOn = false;
  }

  let braking = false;
  if (input.brake) {
    braking = true;
    const brakeDecel = 24;
    if (Math.abs(state.speed) <= brakeDecel * dt) state.speed = 0;
    else state.speed -= Math.sign(state.speed) * brakeDecel * dt;
  } else if (throttle > 0.05) {
    const accel = (input.boost ? 16.5 : 10.5) * (0.75 + 0.25 * mult);
    if (state.speed < -0.2) {
      braking = true;
      state.speed = Math.min(0, state.speed + 20 * dt);
    } else {
      state.speed = Math.min(maxFwdSpeed, state.speed + accel * throttle * dt);
    }
  } else if (throttle < -0.05) {
    if (state.speed > 0.35) {
      braking = true;
      state.speed = Math.max(0, state.speed - 21 * Math.abs(throttle) * dt);
    } else {
      state.speed = Math.max(-maxRevSpeed, state.speed - 7.5 * Math.abs(throttle) * dt);
    }
  } else if (state.cruiseOn) {
    const err = cruiseSpeed - state.speed;
    const a = clamp(err * 1.8, -8, 7.5);
    state.speed = clamp(state.speed + a * dt, 0, maxFwdSpeed);
  } else {
    // Smooth coasting rolling + aerodynamic drag
    const drag = 1.65 + Math.abs(state.speed) * 0.032;
    if (Math.abs(state.speed) <= drag * dt) state.speed = 0;
    else state.speed -= Math.sign(state.speed) * drag * dt;
  }

  state.braking = braking;
  state.reversing = state.speed < -0.25;

  // High-speed steering sensitivity taper so highway cruising stays rock-steady
  const speedRatio = clamp(Math.abs(state.speed) / 28, 0, 1);
  const maxSteerAtSpeed = MAX_STEER_RAD * (1 - 0.56 * speedRatio);
  const targetSteer = steerIn * maxSteerAtSpeed;
  const steerBlend = 1 - Math.exp(-(Math.abs(steerIn) > 0.05 ? 9.5 : 11.5) * dt);
  state.steerAngleRad += (targetSteer - state.steerAngleRad) * steerBlend;

  state.turnSignal = Math.abs(state.steerAngleRad) > 0.16 ? (state.steerAngleRad > 0 ? 1 : -1) : 0;

  // Ackermann bicycle-model yaw rate: omega = (v / L) * tan(delta)
  let omegaRad = 0;
  if (Math.abs(state.speed) > 0.05) {
    omegaRad = (state.speed / wheelbase) * Math.tan(state.steerAngleRad);
    state.yawDeg = (((state.yawDeg + omegaRad * DEG * dt) % 360) + 360) % 360;
  } else if (Math.abs(steerIn) > 0.15 && Math.abs(throttle) > 0.05) {
    // Gentle stationary steering nudge when pulling away from a tight alley
    state.yawDeg = (((state.yawDeg + steerIn * 36 * dt) % 360) + 360) % 360;
  }

  // Physically derived centripetal cornering lean angle for Street-Bike mode (up to ±16°)
  const targetLeanDeg = isBike
    ? clamp(Math.atan((state.speed * omegaRad) / 9.81) * DEG * 1.15, -16, 16)
    : 0;
  state.leanDeg += (targetLeanDeg - state.leanDeg) * (1 - Math.exp(-9.5 * dt));
  if (Math.abs(state.leanDeg) < 0.02 && targetLeanDeg === 0) state.leanDeg = 0;
  state.bellRingAnim = Math.max(0, state.bellRingAnim - dt * 2.4);
  state.cadencePhase = (state.cadencePhase + Math.abs(state.speed) * dt * 0.85) % (Math.PI * 200);

  const yawRad = state.yawDeg * RAD;
  const fwdX = Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);
  const rightX = Math.cos(yawRad);
  const rightZ = Math.sin(yawRad);

  const stepVx = fwdX * state.speed;
  const stepVz = fwdZ * state.speed;

  let nextX = clamp(state.x + stepVx * dt * invSx, bounds[0] + 60, bounds[2] - 60);
  let nextZ = clamp(state.z + stepVz * dt * invSz, bounds[1] + 60, bounds[3] - 60);
  let nextY = safeGround(groundAt, nextX, nextZ);

  // Building collision resolution with smooth true-metre wall slide deflection
  if (collider) {
    scratchFrom.x = state.x;
    scratchFrom.y = state.y + 0.95;
    scratchFrom.z = state.z;
    scratchProbe.x = nextX;
    scratchProbe.y = nextY + 0.95;
    scratchProbe.z = nextZ;
    const stepDistM = Math.hypot((nextX - state.x) * sx, (nextZ - state.z) * sz);
    const hit =
      stepDistM > 0.6 && typeof collider.sweepSphere === 'function'
        ? collider.sweepSphere(scratchFrom, scratchProbe, colliderRadius)
        : collider.resolveSphere(scratchProbe, colliderRadius);
    if (hit.hit) {
      nextX = clamp(scratchProbe.x, bounds[0] + 60, bounds[2] - 60);
      nextZ = clamp(scratchProbe.z, bounds[1] + 60, bounds[3] - 60);
      nextY = safeGround(groundAt, nextX, nextZ);
      const rawNx = (Number.isFinite(hit.nx) ? hit.nx : 0) / sx;
      const rawNz = (Number.isFinite(hit.nz) ? hit.nz : 0) / sz;
      const nLen = Math.hypot(rawNx, rawNz);
      const nx = nLen > 1e-6 ? rawNx / nLen : 0;
      const nz = nLen > 1e-6 ? rawNz / nLen : 0;
      const vn = stepVx * nx + stepVz * nz;
      if (vn < 0) {
        // Project speed onto tangent and damp impact cleanly
        const tangX = stepVx - vn * nx;
        const tangZ = stepVz - vn * nz;
        const tangSpeed = (tangX * fwdX + tangZ * fwdZ) * 0.72;
        state.speed = clamp(tangSpeed, -maxRevSpeed, maxFwdSpeed);
        if (Math.abs(vn) > 6) state.cruiseOn = false;
      }
    }
  }

  state.vx = (nextX - state.x) / dt;
  state.vz = (nextZ - state.z) / dt;
  state.x = nextX;
  state.z = nextZ;
  state.y = nextY;
  state.wheelSpinRad = (state.wheelSpinRad + (state.speed * dt) / wheelRadius) % (Math.PI * 200);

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

export function orbitDriveChaseCamera(
  chase: DriveChaseCamera,
  deltaYawDeg: number,
  deltaPitchDeg: number,
  cameraMode: DriveCameraMode = 'chase',
): void {
  if (!Number.isFinite(deltaYawDeg) || !Number.isFinite(deltaPitchDeg)) return;
  chase.orbitReturning = false;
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
): void {
  const dt = clamp(Number.isFinite(dtRaw) ? dtRaw : 0.016, 0.001, 0.08);
  const sx = Math.max(0.25, scaleX);
  const sz = Math.max(0.25, scaleZ);
  const invSx = 1 / sx;
  const invSz = 1 / sz;

  const modeChanged = chase.lastCameraMode !== state.cameraMode || chase.lastVehicleStyle !== state.vehicleStyle;
  if (modeChanged) {
    chase.lastCameraMode = state.cameraMode;
    chase.lastVehicleStyle = state.vehicleStyle;
    chase.orbitYawDeg = 0;
    chase.orbitPitchDeg = 0;
    chase.orbitDistScale = 1;
    chase.orbitReturning = false;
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

  const yawRad = (state.yawDeg + chase.orbitYawDeg) * RAD;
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
    const eyeX = state.x + (carFwdX * fwdOff + rightX * leanLat) * invSx;
    const eyeZ = state.z + (carFwdZ * fwdOff + rightZ * leanLat) * invSz;
    const eyeY = state.y + eyeHeight + cadenceBob + Math.sin(state.pitchDeg * RAD) * (isBike ? 0.15 : 0.45);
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

  const dist = ((isBike ? BIKE_CHASE_BACK_M : CHASE_BACK_M) + speedNorm * (isBike ? 0.75 : 1.2)) * chase.orbitDistScale;
  const elevRad = clamp((isBike ? 12.5 : 10.5) + chase.orbitPitchDeg, 3, 68) * RAD;
  const horizDist = Math.cos(elevRad) * dist;
  const vertOff = Math.sin(elevRad) * dist;

  const anchorX = state.x;
  const anchorY = state.y + (isBike ? 1.22 : 1.10);
  const anchorZ = state.z;

  let desiredX = anchorX - Math.sin(yawRad) * horizDist * invSx;
  let desiredZ = anchorZ + Math.cos(yawRad) * horizDist * invSz;
  let desiredY = Math.max(anchorY + vertOff, safeGround(groundAt, desiredX, desiredZ) + 0.9);

  if (collider) {
    scratchFrom.x = anchorX;
    scratchFrom.y = anchorY;
    scratchFrom.z = anchorZ;
    scratchTo.x = desiredX;
    scratchTo.y = desiredY;
    scratchTo.z = desiredZ;
    const arm = collider.raycastSpringArm(scratchFrom, scratchTo, 0.55);
    if (arm.hit) {
      const t = Math.max(0.24, arm.t - 0.05);
      desiredX = anchorX + (desiredX - anchorX) * t;
      desiredY = anchorY + (desiredY - anchorY) * t;
      desiredZ = anchorZ + (desiredZ - anchorZ) * t;
    }
    desiredY = Math.max(desiredY, safeGround(groundAt, desiredX, desiredZ) + 0.9);
    scratchCamPos.x = desiredX;
    scratchCamPos.y = desiredY;
    scratchCamPos.z = desiredZ;
    if (collider.resolveSphere(scratchCamPos, 0.45).hit) {
      desiredX = scratchCamPos.x;
      desiredY = Math.max(scratchCamPos.y, safeGround(groundAt, scratchCamPos.x, scratchCamPos.z) + 0.9);
      desiredZ = scratchCamPos.z;
    }
  }

  const lookX = anchorX + Math.sin(yawRad) * 14 * invSx;
  const lookY = anchorY - 0.15 + Math.sin(state.pitchDeg * RAD) * 4;
  const lookZ = anchorZ - Math.cos(yawRad) * 14 * invSz;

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

  const posAlpha = 1 - Math.exp(-9.5 * dt);
  const lookAlpha = 1 - Math.exp(-12 * dt);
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
      // Combine terrain roll (-rollDeg) with Street-Bike dynamic cornering lean (-leanDeg -> +lean leans right!)
      group.rotation.set(0, -state.yawDeg * RAD, 0);
      const totalRollDeg = state.rollDeg + (isBike ? state.leanDeg : 0);
      tiltNode.rotation.set(state.pitchDeg * RAD, 0, -totalRollDeg * RAD);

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
