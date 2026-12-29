import type { Box } from './geo.ts';
import { M_PER_DEG_LAT, ORIGIN, fromLocal, toLocal } from './geo.ts';
import {
  AIRPORT_RUNWAYS,
  AIRPORTS_CATALOG,
  PRIMARY_RUNWAY_LABELS,
  RECIPROCAL_RUNWAY_INFO,
  getAirportApproachRunways,
  inAirportClearing,
  metricScaleAtLat,
  resolveAirportMeta,
  type AirportId,
  type RunwaySpec,
} from './airports-data.ts';
import { viewForward } from './spacemouse-camera.ts';
import { stepCriticallyDampedSpring, type FlightStreamFocus } from './bird-flight.ts';
import type { BuildingColliderQuery } from './building-collider.ts';
import { SCENIC_FLIGHT_PLANS, type ScenicFlightPlanPreset } from './flight-prefs.ts';

export { getAirportApproachRunways, type AirportApproachRunwayOption } from './airports-data.ts';
export { SCENIC_FLIGHT_PLANS, type ScenicFlightPlanPreset };
export type { FlightStreamFocus };

const RAD = Math.PI / 180;
const MPS_TO_KT = 1.94384449;
const MPS_TO_FPM = 196.850394;
const METRES_TO_FEET = 3.280839895;
const EARTH_MEAN_RADIUS_KM = 6371.0088;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smooth01 = (x: number, edge0: number, edge1: number) => {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};
const wrapAngle360 = (deg: number) => ((deg % 360) + 360) % 360;
const wrapAngle180 = (deg: number) => ((((deg + 180) % 360) + 360) % 360) - 180;

function metricScaleAtZ(z: number): { sx: number; sy: number } {
  const lat = clamp(ORIGIN.lat - z / M_PER_DEG_LAT, 20, 50);
  return metricScaleAtLat(lat);
}

/** Height of the 787 fuselage centerline above runway deck when resting on deployed landing gear (m). */
export const AIRLINER_GEAR_HEIGHT = 4.2;
/** Minimum obstacle/terrain clearance when flying away from an active runway (m). */
export const AIRLINER_MIN_CLEARANCE = 24;
/** Horizontal collision core radius of the Boeing 787-8 against 3D skyscrapers (m). */
export const AIRLINER_COLLISION_RADIUS = 11.0;
/** Vertical collision half-height of the Boeing 787-8 fuselage/tail (m). */
export const AIRLINER_COLLISION_VERT_RADIUS = 4.8;
/** Service ceiling FL377 (11,500 m) for realistic nationwide Japanese jet cruise. */
export const AIRLINER_CEILING = 11500;
/** Margin inside travelBounds (m). */
export const AIRLINER_BOUNDS_MARGIN = 750;
/** Turn-back margin near world bounds (m). */
export const AIRLINER_BOUNDS_TURN_ZONE = 1500;

/** Speeds (m/s). */
export const AIRLINER_MAX_SPEED = 185;
/** Realistic high-altitude cruise speed envelope above 1,200 m AGL (~486 kt / Mach 0.82 at FL300+). */
export const AIRLINER_HIGH_ALT_MAX_SPEED = 250;
/** High-altitude cruise warp speed cap when AGL > 1,500 m for fast cross-Honshu flights. */
export const AIRLINER_WARP_MAX_SPEED = 650;
export const AIRLINER_CRUISE_SPEED = 128;
export const AIRLINER_APPROACH_SPEED = 72; // ~140 kt
export const AIRLINER_ROTATE_SPEED = 74; // ~144 kt
export const AIRLINER_STALL_CLEAN = 66; // ~128 kt
export const AIRLINER_STALL_FLAPS15 = 57; // ~111 kt
export const AIRLINER_STALL_FLAPS30 = 50; // ~97 kt

/** Attitude limits (degrees): commercial FBW envelope (Assist ON) vs unrestricted 360° aerobatics (Assist OFF). */
export const AIRLINER_BANK_MAX_DEG = 35;
export const AIRLINER_PITCH_MIN_DEG = -18;
export const AIRLINER_PITCH_MAX_DEG = 22;
export const AIRLINER_MANUAL_PITCH_RATE_DEG = 54;
export const AIRLINER_MANUAL_ROLL_RATE_DEG = 64;

/** Unit orientation quaternion `[qx, qy, qz, qw]` matching Three.js `Euler('YXZ')` `(pitch, -yaw, -bank)`. */
export type AirlinerQuat = [number, number, number, number];

function quatNormalize(q: readonly number[]): AirlinerQuat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len < 1e-9) return [0, 0, 0, 1];
  const inv = 1 / len;
  return [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv];
}

function isValidQuat(q: readonly number[] | undefined): q is AirlinerQuat {
  return (
    Array.isArray(q) &&
    q.length === 4 &&
    Number.isFinite(q[0]) &&
    Number.isFinite(q[1]) &&
    Number.isFinite(q[2]) &&
    Number.isFinite(q[3]) &&
    Math.hypot(q[0], q[1], q[2], q[3]) > 1e-4
  );
}

function quatMultiply(a: readonly number[], b: readonly number[]): AirlinerQuat {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function quatFromAxisAngle(ax: number, ay: number, az: number, angleRad: number): AirlinerQuat {
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  return [ax * s, ay * s, az * s, Math.cos(half)];
}

/** Build unit quaternion matching Three.js `Euler('YXZ')` with `(pitchDeg, -yawDeg, -bankDeg)`. */
export function quatFromYawPitchBank(yawDeg: number, pitchDeg: number, bankDeg: number): AirlinerQuat {
  const qY = quatFromAxisAngle(0, 1, 0, -yawDeg * RAD);
  const qX = quatFromAxisAngle(1, 0, 0, pitchDeg * RAD);
  const qZ = quatFromAxisAngle(0, 0, 1, -bankDeg * RAD);
  return quatNormalize(quatMultiply(quatMultiply(qY, qX), qZ));
}

function quatRotateVec(q: readonly number[], vx: number, vy: number, vz: number): { x: number; y: number; z: number } {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return {
    x: vx + qw * tx + (qy * tz - qz * ty),
    y: vy + qw * ty + (qz * tx - qx * tz),
    z: vz + qw * tz + (qx * ty - qy * tx),
  };
}

/** Extract right (+X), up (+Y), and nose-forward (-Z) world-space unit basis vectors from an aircraft quaternion. */
export function airlinerBasisFromQuat(q: readonly number[]): {
  right: { x: number; y: number; z: number };
  up: { x: number; y: number; z: number };
  forward: { x: number; y: number; z: number };
} {
  return {
    right: quatRotateVec(q, 1, 0, 0),
    up: quatRotateVec(q, 0, 1, 0),
    forward: quatRotateVec(q, 0, 0, -1),
  };
}

function quatSlerp(a: readonly number[], b: readonly number[], t: number): AirlinerQuat {
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  if (dot > 0.9995) {
    return quatNormalize([
      a[0] + (bx - a[0]) * t,
      a[1] + (by - a[1]) * t,
      a[2] + (bz - a[2]) * t,
      a[3] + (bw - a[3]) * t,
    ]);
  }
  const theta0 = Math.acos(clamp(dot, -1, 1));
  const theta = theta0 * t;
  const sinTheta = Math.sin(theta);
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.cos(theta) - (dot * sinTheta) / sinTheta0;
  const s1 = sinTheta / sinTheta0;
  return quatNormalize([
    a[0] * s0 + bx * s1,
    a[1] * s0 + by * s1,
    a[2] * s0 + bz * s1,
    a[3] * s0 + bw * s1,
  ]);
}

function yawPitchBankFromBasis(
  basis: {
    right: { x: number; y: number; z: number };
    up: { x: number; y: number; z: number };
    forward: { x: number; y: number; z: number };
  },
  fallbackYawDeg: number,
  fallbackBankDeg = 0,
): { yawDeg: number; pitchDeg: number; bankDeg: number } {
  const fx = basis.forward.x;
  const fy = basis.forward.y;
  const fz = basis.forward.z;
  const pitchDeg = Math.asin(clamp(fy, -1, 1)) / RAD;
  const horiz = Math.hypot(fx, fz);
  if (horiz > 1e-3) {
    const yawDeg = wrapAngle360(Math.atan2(fx, -fz) / RAD);
    const bankDeg = wrapAngle180(Math.atan2(-basis.right.y, basis.up.y) / RAD);
    return { yawDeg, pitchDeg, bankDeg };
  }
  // Near pure vertical (±90° pitch): keep yaw smooth and derive bank from horizontal right/up projection
  return {
    yawDeg: wrapAngle360(fallbackYawDeg),
    pitchDeg,
    bankDeg: wrapAngle180(fallbackBankDeg),
  };
}

function normalizeVec3(x: number, y: number, z: number, fx = 0, fy = 1, fz = 0): { x: number; y: number; z: number } {
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len < 1e-6) return { x: fx, y: fy, z: fz };
  const inv = 1 / len;
  return { x: x * inv, y: y * inv, z: z * inv };
}

function orthoUpFromForward(
  fwd: { x: number; y: number; z: number },
  refUp: { x: number; y: number; z: number },
  fallbackRight?: { x: number; y: number; z: number },
): { x: number; y: number; z: number } {
  const dot = refUp.x * fwd.x + refUp.y * fwd.y + refUp.z * fwd.z;
  const ux = refUp.x - fwd.x * dot;
  const uy = refUp.y - fwd.y * dot;
  const uz = refUp.z - fwd.z * dot;
  const len = Math.hypot(ux, uy, uz);
  if (len > 1e-4) return { x: ux / len, y: uy / len, z: uz / len };
  if (fallbackRight) {
    // up = cross(right, fwd) in right-handed coords where forward = -Z, right = +X => right × (-Z) = (0,1,0)
    const cx = fallbackRight.y * fwd.z - fallbackRight.z * fwd.y;
    const cy = fallbackRight.z * fwd.x - fallbackRight.x * fwd.z;
    const cz = fallbackRight.x * fwd.y - fallbackRight.y * fwd.x;
    return normalizeVec3(cx, cy, cz, 0, 1, 0);
  }
  return Math.abs(fwd.y) < 0.9 ? orthoUpFromForward(fwd, { x: 0, y: 1, z: 0 }) : { x: 0, y: 0, z: 1 };
}

function rotateAroundUnitAxis(
  v: { x: number; y: number; z: number },
  axis: { x: number; y: number; z: number },
  angleRad: number,
): { x: number; y: number; z: number } {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const dot = axis.x * v.x + axis.y * v.y + axis.z * v.z;
  const cx = axis.y * v.z - axis.z * v.y;
  const cy = axis.z * v.x - axis.x * v.z;
  const cz = axis.x * v.y - axis.y * v.x;
  return {
    x: v.x * c + cx * s + axis.x * dot * (1 - c),
    y: v.y * c + cy * s + axis.y * dot * (1 - c),
    z: v.z * c + cz * s + axis.z * dot * (1 - c),
  };
}

/** Standard 3.0 deg glideslope & ICAO PAPI aiming offset matching airports.ts (340 m past threshold). */
export const AIRLINER_GLIDESLOPE_DEG = 3.0;
export const AIRLINER_AIMING_OFFSET_M = 340;
export const AIRLINER_FINAL_DIST_M = 3500;

/** ICAO PAPI elevation thresholds (degrees) from inner-most (p=0) to outer-most (p=3). */
export const PAPI_ANGLE_THRESHOLDS_DEG: readonly [number, number, number, number] = [
  3.5,
  3.1667,
  2.8333,
  2.5,
];

/** Chase camera defaults for the 56.7 m Boeing 787-8. */
export const AIRLINER_CHASE_DIST = 68;
export const AIRLINER_CHASE_HEIGHT = 13.5;
export const AIRLINER_CHASE_LOOK_AHEAD = 85;

export const DEFAULT_AIRLINER_BOUNDS: Box = [-65000, -30000, 35000, 75000];
/** Nationwide Japan flight bounds covering Okinawa (24°N, 122°E) through Hokkaido (46°N, 146°E). */
export const NATIONWIDE_AIRLINER_BOUNDS: Box = [-1_300_000, -1_300_000, 1_000_000, 1_300_000];

export type AirlinerPhase = 'flying' | 'rollout' | 'stopped' | 'takeoff';
export type FlapsSetting = 0 | 15 | 30;
export type TouchdownGrade = 'butter' | 'good' | 'hard' | 'rough';
export type AirlinerCameraMode = 'chase' | 'cockpit' | 'wing' | 'flyby' | 'spotter';

export const AIRLINER_CAMERA_MODES: readonly AirlinerCameraMode[] = [
  'chase',
  'cockpit',
  'wing',
  'flyby',
  'spotter',
];

export function nextAirlinerCameraMode(cur: AirlinerCameraMode): AirlinerCameraMode {
  const idx = AIRLINER_CAMERA_MODES.indexOf(cur);
  return AIRLINER_CAMERA_MODES[(idx + 1) % AIRLINER_CAMERA_MODES.length];
}

export function isAirlinerCameraMode(v: unknown): v is AirlinerCameraMode {
  return typeof v === 'string' && (AIRLINER_CAMERA_MODES as readonly string[]).includes(v);
}

export interface RunwayApproachFrame {
  runwayId: string;
  airportId: RunwaySpec['airportId'];
  label: string;
  startX: number;
  startZ: number;
  midX: number;
  midZ: number;
  /** True WGS84 metric scale factors at this runway's midpoint latitude. */
  sx: number;
  sy: number;
  /** True-metre unit direction along runway (+X East, +Z South). */
  ux: number;
  uz: number;
  /** True-metre unit right perpendicular (-uz, ux). */
  rx: number;
  rz: number;
  /** True geodesic runway length (m). */
  length: number;
  width: number;
  headingDeg: number;
  deckOffset: number;
  aimingAlong: number;
  offshore: boolean;
  /** Surveyed AIP aerodrome field elevation (m ASL) used as fallback while DEM streams in. */
  elevationM: number;
}

export interface RunwayElevationOptions {
  /** Returns false while DEM elevation at (wx, wz) has not finished streaming yet. */
  groundLoaded?: (wx: number, wz: number) => boolean;
  /** Explicit AIP/ledger field elevation override (m ASL); defaults to the runway's catalog `elevationM`. */
  ledgerElevationM?: number;
}

export interface AirlinerStreamFocusOptions {
  /** Optional active flight plan enabling early pre-descent runway bias when TOD is active. */
  flightPlan?: Pick<AirlinerFlightPlan, 'destRunwayId' | 'distanceKm' | 'todActive'> | null;
  /** Optional explicit destination runway ID to prioritize during pre-descent/approach. */
  targetRunwayId?: string | null;
  /** Optional terrain elevation beneath the aircraft (m ASL); defaults to `state.wheelAgl` when omitted. */
  groundY?: number;
}

export interface TouchdownReport {
  grade: TouchdownGrade;
  sinkMps: number;
  sinkFpm: number;
  centerlineErrM: number;
  alongM: number;
  runwayLabel: string;
  gearWasDown: boolean;
}

export interface ApproachGuidance {
  runway: RunwayApproachFrame;
  /** Signed distance along runway from threshold (< 0 = before threshold, 0..length = over runway). */
  alongM: number;
  /** Signed lateral offset from centerline (+ = right, - = left). */
  acrossM: number;
  /** Positive distance remaining to threshold (0 once past threshold). */
  distToThresholdM: number;
  /** Positive distance remaining to PAPI aiming point (340 m past threshold). */
  distToAimingM: number;
  /** Runway deck elevation at the projected point on the centerline. */
  deckY: number;
  /** Wheel height above runway deck (m). */
  wheelAglM: number;
  /** Geometric elevation angle from PAPI aiming point to aircraft (degrees). */
  glideSlopeAngleDeg: number;
  /** Target glideslope altitude above runway deck at current distance (m). */
  glideSlopeTargetAglM: number;
  /** Glideslope deviation in ILS dots ([-2.5, +2.5], + = high, - = low). */
  glideSlopeDots: number;
  /** Localizer deviation in ILS dots ([-2.5, +2.5], + = aircraft is right of centerline). */
  localizerDots: number;
  /** True when approaching from the runway's approach side and roughly aligned. */
  inApproachCone: boolean;
  /** True when horizontally inside the runway pavement envelope. */
  overRunway: boolean;
  /** Heading error relative to runway heading in [-180, 180] degrees. */
  headingErrDeg: number;
  /**
   * 4 PAPI units ordered left-to-right from the pilot's view (outer-most 2.50° -> inner-most 3.50°):
   * true = WHITE (above threshold), false = RED (below threshold).
   */
  papiWhiteLeftToRight: [boolean, boolean, boolean, boolean];
  /** World-space position of the aiming point on the runway centerline. */
  aimingWorld: { x: number; y: number; z: number };
}

export interface AirlinerFlightState {
  x: number;
  y: number;
  z: number;
  /** Compass heading in degrees (0 = North/-Z, 90 = East/+X). */
  yawDeg: number;
  /** Pitch attitude in degrees (-18..+22, + = nose up). */
  pitchDeg: number;
  /** Bank angle in degrees (-35..+35, + = right wing down). */
  bankDeg: number;
  /** Forward airspeed / groundspeed (m/s). */
  speed: number;
  /** World velocity (m/s). */
  vx: number;
  vy: number;
  vz: number;
  phase: AirlinerPhase;
  /** Commanded throttle in [0, 1]. */
  throttle: number;
  /** Spooled engine N1 power in [0, 1]. */
  engineN1: number;
  /** Selected flap detent (0, 15, or 30 degrees). */
  flaps: FlapsSetting;
  /** Smoothed flap animation state in [0, 1] (0=up, 0.5=15°, 1.0=30°). */
  flapsDeploy: number;
  /** Landing gear selector. */
  gearDown: boolean;
  /** Smoothed landing gear extension in [0, 1]. */
  gearDeploy: number;
  /** Smoothed wing spoiler deployment in [0, 1]. */
  spoilers: number;
  /** Smoothed thrust-reverser cowl deployment in [0, 1]. */
  reverser: number;
  /** Smoothed control-surface inputs in [-1, 1] for visual animation. */
  aileron: number;
  elevator: number;
  rudder: number;
  /** Active aerodynamic warnings. */
  stallWarning: boolean;
  gearWarning: boolean;
  /** Wheel height above surface/runway (m). */
  wheelAgl: number;
  /** Vertical speed (m/s, negative = sink). */
  verticalSpeedMps: number;
  /** Active target runway ID (e.g. 'itm-32L'). */
  activeRunwayId: string | null;
  /** Latest touchdown scorecard after landing. */
  touchdown: TouchdownReport | null;
  /** True on the exact step when main gear touches down (triggers tire smoke burst). */
  justTouchedDown: boolean;
  /** Main/nose landing gear oleo compression in [0, 1]. */
  gearSquat: number;
  /** Turbofan rotor rotation phase (rad). */
  fanPhase: number;
  /** Active chase or cockpit-ish camera mode. */
  cameraMode: AirlinerCameraMode;
  /** Landing assist active flag (persisted on state for HUD visibility). */
  assistEnabled: boolean;
  /** Remaining runway length ahead when rolling out or stopped (m). */
  runwayRemainingM: number;
  /** High-altitude cruise warp toggle (unlocks up to 650 m/s when AGL > 1,500 m). */
  cruiseWarp?: boolean;
  /** Instantaneous building collision impulse in [0, 1] when deflecting off a tall structure. */
  collisionBump?: number;
  /** Smoothed runway deck reference elevation (m ASL) for jump-free DEM arrival reconciliation. */
  anchoredDeckY?: number;
  /** Runway ID currently associated with `anchoredDeckY`. */
  anchoredRunwayId?: string | null;
  /** Normal load factor in Gs (~1.0 level cruise, 1/cos(bank) + pitch-rate G + touchdown shock). */
  gLoad?: number;
  /** Aerodynamic angle of attack in degrees. */
  aoaDeg?: number;
  /** True Mach number relative to ISA altitude speed of sound. */
  machNumber?: number;
  /** Aeroelastic 787 wing lift flex state (~1.0 in 1G cruise, up to ~2.2 in high-G pull-up, negative droop on ground/touchdown). */
  wingFlex?: number;
  /** 2nd-order aeroelastic wing-flex spring velocity. */
  wingFlexVel?: number;
  /** 2nd-order damped oleo landing gear strut compression velocity. */
  gearSquatVel?: number;
  /** True when the nose landing gear is resting on the runway surface. */
  noseGearDown?: boolean;
  /** Single-frame trigger fired when nose gear derotates below 1.2° pitch during rollout. */
  justNoseTouchedDown?: boolean;
  /** Multi-frequency camera shake intensity in [0, 1] (touchdown, rollout joints, reverser, stall buffet, collision). */
  cameraShake?: number;
  /** Continuous ground rollout + reverse-thrust/spoiler rumble intensity in [0, 1]. */
  rolloutRumble?: number;
  /** Single-frame GPWS radio-altimeter callout threshold (m wheelAgl) crossed descending past [30, 15, 9, 6, 3]. */
  gpwsCalloutM?: number | null;
  /** Gently smoothed roll/steer actuation in [-1, 1] for crisp hydraulic feel. */
  controlSmoothX?: number;
  /** Gently smoothed pitch actuation in [-1, 1] for crisp hydraulic feel. */
  controlSmoothY?: number;
  /** Gimbal-lock-free 3D unit orientation quaternion `[qx, qy, qz, qw]` for full 360° pitch loops and rolls. */
  quat?: AirlinerQuat;
  /** 2nd-order body roll angular velocity (deg/s) for authentic 787 wing rotational inertia. */
  rollRateDeg?: number;
  /** 2nd-order body pitch angular velocity (deg/s) for authentic elevator authority & damping. */
  pitchRateDeg?: number;
  /** 2nd-order yaw angular velocity (deg/s). */
  yawRateDeg?: number;
  /** Aerodynamic sideslip angle β (deg) from adverse yaw & Dutch-roll weathercock damping. */
  sideslipDeg?: number;
  /** Sideslip angular velocity (deg/s) for damped weathercock oscillation. */
  sideslipVelDeg?: number;
  /** Inertial aerodynamic flight path pitch angle γ (deg), separated from nose pitch θ. */
  flightPathPitchDeg?: number;
  /** Inertial ground/air track heading (deg), lagging nose yaw slightly in turns for mass momentum. */
  flightPathYawDeg?: number;
  /** Continuous phase for subtle atmospheric micro-turbulence (rad). */
  turbulencePhase?: number;
  /** Live atmospheric wind-from direction in degrees (aviation METAR convention, 0..360). */
  windDirDeg?: number;
  /** Live atmospheric wind speed in knots (altitude-sheared & weather-modulated). */
  windSpeedKt?: number;
  /** Live signed crosswind component in knots relative to active runway/nose (+ from right). */
  crosswindKt?: number;
  /** Live normalized atmospheric turbulence intensity in [0, 1] (modulated by weather & gusts). */
  turbulenceLevel?: number;
}

/** Alias for `AirlinerFlightState`. */
export type AirlinerState = AirlinerFlightState;

export interface AirlinerWindSample {
  /** Direction wind is blowing FROM in degrees (METAR convention, 0..360). */
  dirDeg: number;
  /** Wind speed in knots. */
  speedKt: number;
  /** Horizontal wind velocity vector in world m/s (direction air moves TOWARD). */
  windVxMps: number;
  windVzMps: number;
  /** Instantaneous coherent gust multiplier (~0.75..1.45). */
  gustFactor: number;
  /** Normalized turbulence severity in [0, 1] (scales roll/pitch gusts & wind-shear audio). */
  turbLevel: number;
}

const _windScratch: AirlinerWindSample = {
  dirDeg: 295,
  speedKt: 7,
  windVxMps: 0,
  windVzMps: 0,
  gustFactor: 1,
  turbLevel: 0.15,
};

/**
 * Pure, deterministic, altitude-sheared atmospheric wind & coherent gust model across Japan.
 * - Surface winds sit around a realistic coastal breeze (6-11 kt clear, 14-24 kt in rain/snow)
 * - Veers clockwise (+18 deg) and strengthens smoothly aloft (22-42 kt at 3,000 m+)
 * - Coherent multi-frequency gust waves avoid robotic static feel while keeping landings smooth.
 */
export function evaluateAirlinerWind(
  x: number,
  y: number,
  z: number,
  timeSec: number,
  weatherRain = 0,
  weatherSnow = 0,
  cloudVeil = 0,
  out?: AirlinerWindSample,
): AirlinerWindSample {
  const safeX = Number.isFinite(x) ? x : 0;
  const safeY = Number.isFinite(y) ? Math.max(0, y) : 0;
  const safeZ = Number.isFinite(z) ? z : 0;
  const t = Number.isFinite(timeSec) ? timeSec : 0;
  const rain = clamp(Number.isFinite(weatherRain) ? weatherRain : 0, 0, 1);
  const snow = clamp(Number.isFinite(weatherSnow) ? weatherSnow : 0, 0, 1);
  const cloud = clamp(Number.isFinite(cloudVeil) ? cloudVeil : 0, 0, 1);
  const storm = clamp(Math.max(rain, snow * 0.85), 0, 1);

  // Smooth regional variation + classic Ekman altitude veer (+18 deg from surface to 3,500 m)
  const altBlend = smooth01(safeY, 120, 3600);
  const regionWave = Math.sin(safeX * 1.4e-5 + safeZ * 1.1e-5 + t * 0.008) * 18;
  const dirDeg = wrapAngle360(292 + regionWave + altBlend * 18 + storm * 24);

  // Coherent multi-frequency gust envelope (~0.08..0.24 Hz)
  const gustWave =
    Math.sin(t * 0.52 + safeX * 9e-5) * 0.52 +
    Math.sin(t * 1.17 + safeZ * 1.3e-4 + 1.1) * 0.31 +
    Math.sin(t * 2.05 + 2.4) * 0.17;
  const gustFactor = clamp(1 + gustWave * (0.16 + storm * 0.28 + cloud * 0.12), 0.65, 1.55);

  const baseSurfaceKt = 6.5 + Math.sin(safeX * 2.1e-5 - safeZ * 1.7e-5) * 2.2 + storm * 11.5 + cloud * 3.0;
  const aloftAddKt = altBlend * (21 + storm * 10);
  const speedKt = clamp((baseSurfaceKt + aloftAddKt) * gustFactor, 2, 58);

  const speedMps = speedKt / 1.943844;
  // Wind blows FROM dirDeg -> air mass moves TOWARD (dirDeg + 180)
  const towardRad = (dirDeg + 180) * RAD;
  const windVxMps = Math.sin(towardRad) * speedMps;
  const windVzMps = -Math.cos(towardRad) * speedMps;

  const turbLevel = clamp(0.12 + storm * 0.56 + cloud * 0.24 + Math.max(0, gustFactor - 1) * 0.45, 0, 1);

  if (out) {
    out.dirDeg = dirDeg;
    out.speedKt = speedKt;
    out.windVxMps = windVxMps;
    out.windVzMps = windVzMps;
    out.gustFactor = gustFactor;
    out.turbLevel = turbLevel;
    return out;
  }
  return { dirDeg, speedKt, windVxMps, windVzMps, gustFactor, turbLevel };
}

export interface AirlinerFlightInput {
  /** Roll / nosewheel steer in [-1, 1] (-1 = left, +1 = right). */
  steerX: number;
  /** Pitch steer in [-1, 1] (-1 = nose down, +1 = pull up). */
  steerY: number;
  /** Hold to increase throttle / TOGA. */
  throttleUp?: boolean;
  /** Hold to decrease throttle. */
  throttleDown?: boolean;
  /** Explicit target throttle override in [0, 1] (e.g. from HUD slider); omit to keep current throttle. */
  throttleSet?: number;
  /** Hold for airbrake in flight or wheel brakes + thrust reversers on runway. */
  brake?: boolean;
  /** Enable gentle approach/flare/centerline assist (recommended on phones). */
  assist?: boolean;
  /** Optional high-altitude cruise warp toggle (up to 650 m/s when AGL > 1,500 m). */
  cruiseWarp?: boolean;
  /** Optional live rain intensity in [0, 1] driving wind gusts and approach turbulence. */
  weatherRain?: number;
  /** Optional live snow intensity in [0, 1] driving winter crosswinds and gusts. */
  weatherSnow?: number;
  /** Optional cloud immersion density in [0, 1] driving in-cloud turbulence. */
  cloudVeil?: number;
}

export interface AirlinerChaseCameraState {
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
  /** Spring-arm distance scale in (0, 1] keeping chase camera clear of nearby towers. */
  armScale?: number;
  /** Accumulated camera shake oscillator phase (rad). */
  shakePhase?: number;
  /** Damped transient shake impulse in [0, 1] from touchdown/nose-contact/collision shocks. */
  shakeImpulse?: number;
  /** Gimbal-lock-free parallel-transported camera forward direction for 360° pitch loops & rolls. */
  camFwdX?: number;
  camFwdY?: number;
  camFwdZ?: number;
  /** Gimbal-lock-free camera world-up vector matching Three.js `camera.up` (zero flip at ±90° pitch). */
  upX?: number;
  upY?: number;
  upZ?: number;
  /** Free 360° chase/wing orbit azimuth offset around aircraft (deg, 0 = behind tail / default window look). */
  orbitYawDeg?: number;
  /** Free chase/wing orbit elevation offset (deg, clamped per view). */
  orbitPitchDeg?: number;
  /** Smooth chase camera orbit zoom distance multiplier in [0.55, 2.5]. */
  orbitDistScale?: number;
  /** True while smoothly springing orbit offsets back to default after `Home` / double-click. */
  orbitReturning?: boolean;
  /** Anchored world-space observer position for `flyby` and `spotter` cameras. */
  fixedCamX?: number;
  fixedCamY?: number;
  fixedCamZ?: number;
  /** Camera mode that last anchored `fixedCam*` so switching modes places a fresh vantage immediately. */
  fixedCamMode?: AirlinerCameraMode;
  /** Runway ID anchored by `spotter` camera (or null for air-to-air spotting). */
  fixedCamRunwayId?: string | null;
  /** Alternating left/right side sign for sequential `flyby` passes. */
  flybySideSign?: number;
  /** Smoothed dynamic telephoto FOV offset (deg) for external `flyby` / `spotter` cameras. */
  spotterFovOffset?: number;
}

const GPWS_CALLOUT_THRESHOLDS_M: readonly number[] = [30, 15, 9, 6, 3];

function isaSpeedOfSoundMps(altM: number): number {
  return 340.3 - 0.00405 * clamp(Number.isFinite(altM) ? altM : 0, 0, 11000);
}

/** Exact unconditionally stable 2nd-order damped harmonic oscillator step (underdamped or critically damped). */
function stepDampedSpring(
  x: number,
  v: number,
  target: number,
  omega: number,
  zeta: number,
  dt: number,
): { value: number; velocity: number } {
  if (dt <= 0) return { value: x, velocity: v };
  const x0 = x - target;
  if (zeta < 0.999) {
    const wd = omega * Math.sqrt(Math.max(1e-6, 1 - zeta * zeta));
    const decay = Math.exp(-zeta * omega * dt);
    const cos = Math.cos(wd * dt);
    const sin = Math.sin(wd * dt);
    const b = (v + zeta * omega * x0) / wd;
    const nextX = target + decay * (x0 * cos + b * sin);
    const nextV = decay * ((b * wd - x0 * zeta * omega) * cos - (x0 * wd + b * zeta * omega) * sin);
    return { value: nextX, velocity: nextV };
  }
  return stepCriticallyDampedSpring(x, v, target, 0, omega, dt);
}

function resolveGpwsCrossingM(prevWheelAgl: number, nextWheelAgl: number, vy: number): number | null {
  if (vy >= -0.25 || nextWheelAgl >= prevWheelAgl) return null;
  let crossed: number | null = null;
  for (let i = 0; i < GPWS_CALLOUT_THRESHOLDS_M.length; i++) {
    const t = GPWS_CALLOUT_THRESHOLDS_M[i];
    if (prevWheelAgl > t && nextWheelAgl <= t) {
      crossed = t;
    }
  }
  return crossed;
}

const AIRPORT_OFFSHORE_MAP = new Map(AIRPORTS_CATALOG.map((a) => [a.id, Boolean(a.offshore)]));
const AIRPORT_ELEVATION_MAP = new Map(AIRPORTS_CATALOG.map((a) => [a.id, a.elevationM]));

function runwayMinFloor(rwy: Pick<RunwayApproachFrame, 'offshore'>): number {
  return rwy.offshore ? 0.5 : -50;
}

/**
 * Resolve true ground elevation beneath a runway point, anchoring safely to the airport's
 * surveyed AIP ledger elevation (`elevationM`, e.g. Hiroshima HIJ 331 m) whenever DEM has not
 * finished streaming (`!groundLoaded` or `ground` returns 0 m on an inland high-elevation airport).
 */
export function resolveRunwayGroundElevation(
  wx: number,
  wz: number,
  runway: Pick<RunwayApproachFrame, 'offshore' | 'elevationM'>,
  ground: (x: number, z: number) => number,
  options?: RunwayElevationOptions,
): { elevationM: number; fromLedger: boolean } {
  const minFloor = runwayMinFloor(runway);
  const ledger = Number.isFinite(options?.ledgerElevationM)
    ? (options!.ledgerElevationM as number)
    : Number.isFinite(runway.elevationM)
      ? runway.elevationM
      : 0;

  if (options?.groundLoaded && !options.groundLoaded(wx, wz)) {
    return { elevationM: Math.max(minFloor, ledger), fromLedger: true };
  }

  const raw = ground(wx, wz);
  const rawValid = Number.isFinite(raw);
  if (!rawValid) {
    return { elevationM: Math.max(minFloor, ledger), fromLedger: true };
  }

  // Without an explicit groundLoaded predicate, treat a 0 m reading on an inland high-elevation
  // airport (e.g. Hiroshima HIJ 331 m, Narita NRT 43 m) as unloaded DEM and anchor to ledger.
  if (!options?.groundLoaded && !runway.offshore && ledger >= 30 && Math.abs(raw) < 0.5) {
    return { elevationM: Math.max(minFloor, ledger), fromLedger: true };
  }

  return { elevationM: Math.max(minFloor, raw), fromLedger: false };
}

function buildRunwayFrame(spec: RunwaySpec, reverse = false): RunwayApproachFrame {
  const a = toLocal(spec.start[0], spec.start[1]);
  const b = toLocal(spec.end[0], spec.end[1]);
  const start = reverse ? b : a;
  const end = reverse ? a : b;
  const midLat = (spec.start[0] + spec.end[0]) * 0.5;
  const { sx, sy } = metricScaleAtLat(midLat);
  const dxM = (end.x - start.x) * sx;
  const dzM = (end.z - start.z) * sy;
  const length = Math.hypot(dxM, dzM) || 1;
  const ux = dxM / length;
  const uz = dzM / length;
  const rx = -uz;
  const rz = ux;
  const headingDeg = wrapAngle360(Math.atan2(ux, -uz) / RAD);
  const info = reverse
    ? RECIPROCAL_RUNWAY_INFO[spec.id] ?? { id: `${spec.id}-rev`, label: `${spec.id.toUpperCase()} REV` }
    : { id: spec.id, label: PRIMARY_RUNWAY_LABELS[spec.id] ?? spec.id.toUpperCase() };
  return {
    runwayId: info.id,
    airportId: spec.airportId,
    label: info.label,
    startX: start.x,
    startZ: start.z,
    midX: (a.x + b.x) * 0.5,
    midZ: (a.z + b.z) * 0.5,
    sx,
    sy,
    ux,
    uz,
    rx,
    rz,
    length,
    width: spec.width,
    headingDeg,
    deckOffset: spec.deckOffset,
    aimingAlong: AIRLINER_AIMING_OFFSET_M,
    offshore: Boolean(spec.offshore || AIRPORT_OFFSHORE_MAP.get(spec.airportId)),
    elevationM: AIRPORT_ELEVATION_MAP.get(spec.airportId) ?? 0,
  };
}

/** Precomputed approach frames for all modeled Japanese runways nationwide (both directions). */
export const RUNWAY_APPROACH_FRAMES: readonly RunwayApproachFrame[] = [
  ...AIRPORT_RUNWAYS.map((r) => buildRunwayFrame(r, false)),
  ...AIRPORT_RUNWAYS.map((r) => buildRunwayFrame(r, true)),
];

function findRunwayFrame(runwayId: string | null | undefined): RunwayApproachFrame | null {
  if (!runwayId) return null;
  const exact = RUNWAY_APPROACH_FRAMES.find((r) => r.runwayId === runwayId);
  if (exact) return exact;
  const meta = resolveAirportMeta(runwayId);
  if (meta) {
    return RUNWAY_APPROACH_FRAMES.find((r) => r.runwayId === meta.defaultApproachRunwayId) ?? null;
  }
  return null;
}

export function getRunwayFrame(runwayId: string): RunwayApproachFrame {
  const found = findRunwayFrame(runwayId);
  if (found) return found;
  return (
    RUNWAY_APPROACH_FRAMES.find((r) => r.runwayId === 'itm-32L') ??
    RUNWAY_APPROACH_FRAMES[0]
  );
}

/** Compute ICAO PAPI left-to-right white/red pattern for a given elevation angle in degrees. */
export function computePapiLights(angleDeg: number): [boolean, boolean, boolean, boolean] {
  // Left-to-right from pilot's seat = outer-most (p=3, 2.50°) -> inner-most (p=0, 3.50°).
  return [
    angleDeg > PAPI_ANGLE_THRESHOLDS_DEG[3],
    angleDeg > PAPI_ANGLE_THRESHOLDS_DEG[2],
    angleDeg > PAPI_ANGLE_THRESHOLDS_DEG[1],
    angleDeg > PAPI_ANGLE_THRESHOLDS_DEG[0],
  ];
}

/** Stall speed (m/s) for a given flap deployment in [0, 1]. */
export function airlinerStallSpeed(flapsDeploy: number): number {
  const f = clamp(flapsDeploy, 0, 1);
  if (f <= 0.5) {
    return AIRLINER_STALL_CLEAN + (AIRLINER_STALL_FLAPS15 - AIRLINER_STALL_CLEAN) * (f * 2);
  }
  return AIRLINER_STALL_FLAPS15 + (AIRLINER_STALL_FLAPS30 - AIRLINER_STALL_FLAPS15) * ((f - 0.5) * 2);
}

/** Convert airspeed m/s to knots. */
export function mpsToKnots(mps: number): number {
  return Math.max(0, mps) * MPS_TO_KT;
}

/** Convert vertical speed m/s to feet per minute. */
export function mpsToFpm(mps: number): number {
  return mps * MPS_TO_FPM;
}

/** Evaluate ILS / PAPI approach guidance for a specific runway frame (latitude-corrected true metres). */
export function evaluateRunwayGuidance(
  pos: { x: number; y: number; z: number; yawDeg: number },
  runway: RunwayApproachFrame,
  ground: (x: number, z: number) => number,
  options?: RunwayElevationOptions,
): ApproachGuidance {
  const dxM = (pos.x - runway.startX) * runway.sx;
  const dzM = (pos.z - runway.startZ) * runway.sy;
  const alongM = dxM * runway.ux + dzM * runway.uz;
  const acrossM = dxM * runway.rx + dzM * runway.rz;
  const projAlong = clamp(alongM, 0, runway.length);
  const projX = runway.startX + (runway.ux * projAlong) / runway.sx;
  const projZ = runway.startZ + (runway.uz * projAlong) / runway.sy;
  const deckY = resolveRunwayGroundElevation(projX, projZ, runway, ground, options).elevationM + runway.deckOffset;

  const aimX = runway.startX + (runway.ux * runway.aimingAlong) / runway.sx;
  const aimZ = runway.startZ + (runway.uz * runway.aimingAlong) / runway.sy;
  const aimDeckY = resolveRunwayGroundElevation(aimX, aimZ, runway, ground, options).elevationM + runway.deckOffset;

  const distToThresholdM = Math.max(0, -alongM);
  const distToAimingM = Math.max(1, runway.aimingAlong - alongM);
  const wheelAglM = pos.y - (deckY + AIRLINER_GEAR_HEIGHT);
  const heightAboveAim = Math.max(0, pos.y - (aimDeckY + 1.45));
  const glideSlopeAngleDeg = Math.atan2(heightAboveAim, distToAimingM) / RAD;
  const glideSlopeTargetAglM = Math.max(0, distToAimingM * Math.tan(AIRLINER_GLIDESLOPE_DEG * RAD));
  const glideSlopeDots = clamp((glideSlopeAngleDeg - AIRLINER_GLIDESLOPE_DEG) / 0.35, -2.5, 2.5);
  const locAngleDeg = Math.atan2(acrossM, Math.max(350, distToAimingM)) / RAD;
  const localizerDots = clamp(locAngleDeg / 1.25, -2.5, 2.5);
  const headingErrDeg = wrapAngle180(pos.yawDeg - runway.headingDeg);
  const overRunway =
    alongM >= -70 &&
    alongM <= runway.length + 90 &&
    Math.abs(acrossM) <= Math.max(runway.width * 1.35, 85);
  const inApproachCone =
    alongM >= -10000 &&
    alongM <= runway.length + 200 &&
    Math.abs(acrossM) <= Math.max(450, Math.abs(alongM) * 0.38 + 300) &&
    Math.abs(headingErrDeg) <= 55;

  return {
    runway,
    alongM,
    acrossM,
    distToThresholdM,
    distToAimingM,
    deckY,
    wheelAglM,
    glideSlopeAngleDeg,
    glideSlopeTargetAglM,
    glideSlopeDots,
    localizerDots,
    inApproachCone,
    overRunway,
    headingErrDeg,
    papiWhiteLeftToRight: computePapiLights(glideSlopeAngleDeg),
    aimingWorld: { x: aimX, y: aimDeckY + 1.45, z: aimZ },
  };
}

const GUIDANCE_PREFILTER_RADIUS_M = 40_000;
const GUIDANCE_PREFILTER_RADIUS_SQ = GUIDANCE_PREFILTER_RADIUS_M * GUIDANCE_PREFILTER_RADIUS_M;

/** Find the best active runway for guidance (pre-filters runways within 40 km with true latitude-corrected metrics). */
export function findBestRunwayGuidance(
  pos: { x: number; y: number; z: number; yawDeg: number },
  ground: (x: number, z: number) => number,
  preferredRunwayId: string | null = null,
  options?: RunwayElevationOptions,
): ApproachGuidance | null {
  // Pre-filter nationwide runways to only those within 40 km true metric distance before sampling terrain.
  const nearby: RunwayApproachFrame[] = [];
  for (let i = 0; i < RUNWAY_APPROACH_FRAMES.length; i++) {
    const r = RUNWAY_APPROACH_FRAMES[i];
    const dxMid = (pos.x - r.midX) * r.sx;
    const dzMid = (pos.z - r.midZ) * r.sy;
    if (dxMid * dxMid + dzMid * dzMid <= GUIDANCE_PREFILTER_RADIUS_SQ) {
      nearby.push(r);
    }
  }
  if (nearby.length === 0) return null;

  // Always prioritize a runway the aircraft is actually positioned directly over (e.g. switching from 32L to 32R or 14R).
  let bestOver: ApproachGuidance | null = null;
  let bestOverScore = Infinity;
  for (const r of nearby) {
    const g = evaluateRunwayGuidance(pos, r, ground, options);
    if (g.overRunway && Math.abs(g.headingErrDeg) <= 85) {
      const score = Math.abs(g.acrossM) + Math.abs(g.headingErrDeg) * 3;
      if (score < bestOverScore) {
        bestOverScore = score;
        bestOver = g;
      }
    }
  }
  if (bestOver) return bestOver;

  if (preferredRunwayId) {
    const pref = nearby.find((r) => r.runwayId === preferredRunwayId);
    if (pref) {
      const g = evaluateRunwayGuidance(pos, pref, ground, options);
      if (
        g.alongM > -12000 &&
        g.alongM < pref.length + 1500 &&
        Math.abs(g.acrossM) < 4500 &&
        Math.abs(g.headingErrDeg) <= 85
      ) {
        return g;
      }
    }
  }

  let best: ApproachGuidance | null = null;
  let bestScore = Infinity;
  for (const r of nearby) {
    const g = evaluateRunwayGuidance(pos, r, ground, options);
    if (!g.inApproachCone) continue;
    const score = g.distToThresholdM + Math.abs(g.acrossM) * 2.5 + Math.abs(g.headingErrDeg) * 25;
    if (score < bestScore) {
      bestScore = score;
      best = g;
    }
  }
  if (best) return best;

  // Fallback when maneuvering anywhere inside a modeled airfield clearing (aprons/taxiways).
  if (inAirportClearing(pos.x, pos.z)) {
    let closest: ApproachGuidance | null = null;
    let closestScore = Infinity;
    for (const r of nearby) {
      const g = evaluateRunwayGuidance(pos, r, ground, options);
      const dist = Math.hypot(Math.max(0, -g.alongM, g.alongM - r.length), g.acrossM);
      if (dist > 2500) continue;
      const score = dist + Math.abs(g.headingErrDeg) * 12;
      if (score < closestScore) {
        closestScore = score;
        closest = g;
      }
    }
    return closest;
  }
  return null;
}

/** Classify touchdown quality from vertical sink rate, centerline error, and gear state. */
export function classifyTouchdown(
  sinkMps: number,
  centerlineErrM: number,
  alongM: number,
  runwayLabel: string,
  gearWasDown: boolean,
): TouchdownReport {
  const safeSink = Math.max(0, sinkMps);
  const safeErr = Math.max(0, centerlineErrM);
  let grade: TouchdownGrade;
  if (!gearWasDown) grade = 'rough';
  else if (safeSink <= 1.45 && safeErr <= 14) grade = 'butter';
  else if (safeSink <= 2.8) grade = 'good';
  else if (safeSink <= 5.2) grade = 'hard';
  else grade = 'rough';

  return {
    grade,
    sinkMps: safeSink,
    sinkFpm: safeSink * MPS_TO_FPM,
    centerlineErrM: safeErr,
    alongM,
    runwayLabel,
    gearWasDown,
  };
}

/** Create an airliner cruising smoothly from the current camera pose. */
export function createAirlinerCruiseState(
  camPos: { x: number; y: number; z: number },
  yawDeg: number,
  pitchDeg: number,
  surfaceHeight: (x: number, z: number) => number,
  bounds: Box = DEFAULT_AIRLINER_BOUNDS,
  assistEnabled = false,
): AirlinerFlightState {
  const safeYaw = wrapAngle360(Number.isFinite(yawDeg) ? yawDeg : 0);
  const safePitch = clamp(Number.isFinite(pitchDeg) ? pitchDeg * 0.35 : 0, -6, 8);
  const yawRad = safeYaw * RAD;
  const sinY = Math.sin(yawRad);
  const cosY = Math.cos(yawRad);

  const minX = bounds[0] + AIRLINER_BOUNDS_MARGIN;
  const maxX = bounds[2] - AIRLINER_BOUNDS_MARGIN;
  const minZ = bounds[1] + AIRLINER_BOUNDS_MARGIN;
  const maxZ = bounds[3] - AIRLINER_BOUNDS_MARGIN;

  const { sx, sy } = metricScaleAtZ(camPos.z);
  const spawnX = clamp(camPos.x + (sinY * AIRLINER_CHASE_DIST) / sx, minX, maxX);
  const spawnZ = clamp(camPos.z - (cosY * AIRLINER_CHASE_DIST) / sy, minZ, maxZ);
  const floor = surfaceHeight(spawnX, spawnZ);
  const desiredY = Math.max(floor + 240, camPos.y - AIRLINER_CHASE_HEIGHT);
  const spawnY = clamp(desiredY, floor + 140, AIRLINER_CEILING - 60);
  const speed = AIRLINER_CRUISE_SPEED;
  const fwd = viewForward(safeYaw, safePitch);
  const spawnScale = metricScaleAtZ(spawnZ);

  return {
    x: spawnX,
    y: spawnY,
    z: spawnZ,
    yawDeg: safeYaw,
    pitchDeg: safePitch,
    bankDeg: 0,
    speed,
    vx: (fwd.x * speed) / spawnScale.sx,
    vy: fwd.y * speed,
    vz: (fwd.z * speed) / spawnScale.sy,
    phase: 'flying',
    throttle: 0.64,
    engineN1: 0.64,
    flaps: 0,
    flapsDeploy: 0,
    gearDown: false,
    gearDeploy: 0,
    spoilers: 0,
    reverser: 0,
    aileron: 0,
    elevator: 0,
    rudder: 0,
    stallWarning: false,
    gearWarning: false,
    wheelAgl: Math.max(0, spawnY - (floor + AIRLINER_GEAR_HEIGHT)),
    verticalSpeedMps: fwd.y * speed,
    activeRunwayId: null,
    touchdown: null,
    justTouchedDown: false,
    gearSquat: 0,
    fanPhase: 0,
    cameraMode: 'chase',
    assistEnabled,
    runwayRemainingM: 0,
    cruiseWarp: false,
    gLoad: 1.0,
    aoaDeg: 2.0,
    machNumber: speed / isaSpeedOfSoundMps(spawnY),
    wingFlex: 1.0,
    wingFlexVel: 0,
    gearSquatVel: 0,
    noseGearDown: false,
    justNoseTouchedDown: false,
    cameraShake: 0,
    rolloutRumble: 0,
    gpwsCalloutM: null,
    controlSmoothX: 0,
    controlSmoothY: 0,
    rollRateDeg: 0,
    pitchRateDeg: 0,
    yawRateDeg: 0,
    sideslipDeg: 0,
    sideslipVelDeg: 0,
    flightPathPitchDeg: safePitch,
    flightPathYawDeg: safeYaw,
    turbulencePhase: 0,
  };
}

/**
 * Construct a stable airborne cruise state after a mid-flight map/atlas jump
 * (e.g. cruising over Kyoto -> clicking Mt. Fuji or Sapporo), preserving `cameraMode`
 * (`chase` / `cockpit`) and `assistEnabled` while guaranteeing safe clearance above `groundY`.
 */
export function computeResumedAirlinerSpawn(
  wx: number,
  wz: number,
  groundY: number,
  prevState: Pick<AirlinerFlightState, 'cameraMode' | 'assistEnabled'> &
    Partial<Pick<AirlinerFlightState, 'yawDeg' | 'speed' | 'cruiseWarp'>>,
  headingDeg?: number,
  aglM = 650,
): AirlinerFlightState {
  const safeWx = Number.isFinite(wx) ? wx : 0;
  const safeWz = Number.isFinite(wz) ? wz : 0;
  const safeGroundY = Number.isFinite(groundY) ? groundY : 0;
  const rawHeading =
    typeof headingDeg === 'number' && Number.isFinite(headingDeg)
      ? headingDeg
      : typeof prevState.yawDeg === 'number' && Number.isFinite(prevState.yawDeg)
        ? prevState.yawDeg
        : 0;
  const safeYaw = wrapAngle360(rawHeading);

  const minSafeAgl = Math.max(AIRLINER_MIN_CLEARANCE + 216, 240);
  const desiredAgl = Number.isFinite(aglM) ? Math.max(minSafeAgl, aglM) : 650;
  const minSafeY = safeGroundY + minSafeAgl;
  const maxSafeY = Math.max(AIRLINER_CEILING - 60, minSafeY);
  const spawnY = clamp(safeGroundY + desiredAgl, minSafeY, maxSafeY);

  const safeSpeed =
    typeof prevState.speed === 'number' && Number.isFinite(prevState.speed) && prevState.speed >= AIRLINER_CRUISE_SPEED * 0.85
      ? clamp(prevState.speed, AIRLINER_CRUISE_SPEED, AIRLINER_HIGH_ALT_MAX_SPEED)
      : AIRLINER_CRUISE_SPEED;

  const yawRad = safeYaw * RAD;
  const { sx, sy } = metricScaleAtZ(safeWz);
  const cameraMode: AirlinerCameraMode = isAirlinerCameraMode(prevState.cameraMode) ? prevState.cameraMode : 'chase';

  return {
    x: safeWx,
    y: spawnY,
    z: safeWz,
    yawDeg: safeYaw,
    pitchDeg: 0,
    bankDeg: 0,
    speed: safeSpeed,
    vx: (Math.sin(yawRad) * safeSpeed) / sx,
    vy: 0,
    vz: (-Math.cos(yawRad) * safeSpeed) / sy,
    phase: 'flying',
    throttle: 0.64,
    engineN1: 0.64,
    flaps: 0,
    flapsDeploy: 0,
    gearDown: false,
    gearDeploy: 0,
    spoilers: 0,
    reverser: 0,
    aileron: 0,
    elevator: 0,
    rudder: 0,
    stallWarning: false,
    gearWarning: false,
    wheelAgl: Math.max(0, spawnY - (safeGroundY + AIRLINER_GEAR_HEIGHT)),
    verticalSpeedMps: 0,
    activeRunwayId: null,
    touchdown: null,
    justTouchedDown: false,
    gearSquat: 0,
    fanPhase: 0,
    cameraMode,
    assistEnabled: Boolean(prevState.assistEnabled),
    runwayRemainingM: 0,
    cruiseWarp: Boolean(prevState.cruiseWarp),
    collisionBump: 0,
    anchoredDeckY: undefined,
    anchoredRunwayId: null,
    gLoad: 1.0,
    aoaDeg: 2.0,
    machNumber: safeSpeed / isaSpeedOfSoundMps(spawnY),
    wingFlex: 1.0,
    wingFlexVel: 0,
    gearSquatVel: 0,
    noseGearDown: false,
    justNoseTouchedDown: false,
    cameraShake: 0,
    rolloutRumble: 0,
    gpwsCalloutM: null,
    controlSmoothX: 0,
    controlSmoothY: 0,
    rollRateDeg: 0,
    pitchRateDeg: 0,
    yawRateDeg: 0,
    sideslipDeg: 0,
    sideslipVelDeg: 0,
    flightPathPitchDeg: 0,
    flightPathYawDeg: safeYaw,
    turbulencePhase: 0,
  };
}

/**
 * Spawn the airliner configured and stabilized on a 3° final approach to any runway in `AIRPORT_RUNWAYS`
 * nationwide, using true latitude-corrected WGS84 metrics for length, heading, localizer, and glideslope.
 * Anchors safely to the airport's AIP ledger elevation (`elevationM`) whenever DEM is not yet loaded.
 */
export function createRunwayApproachState(
  groundAt: (x: number, z: number) => number,
  runwayId = 'itm-32L',
  distBeforeThresholdM = 3400,
  assistEnabled = false,
  cameraMode: AirlinerCameraMode = 'chase',
  options?: RunwayElevationOptions,
): AirlinerFlightState {
  const rwy = getRunwayFrame(runwayId);
  const along = -Math.max(400, distBeforeThresholdM);
  const x = rwy.startX + (rwy.ux * along) / rwy.sx;
  const z = rwy.startZ + (rwy.uz * along) / rwy.sy;

  const aimX = rwy.startX + (rwy.ux * rwy.aimingAlong) / rwy.sx;
  const aimZ = rwy.startZ + (rwy.uz * rwy.aimingAlong) / rwy.sy;
  const deckY = resolveRunwayGroundElevation(aimX, aimZ, rwy, groundAt, options).elevationM + rwy.deckOffset;
  const distToAim = rwy.aimingAlong - along;
  const y = deckY + AIRLINER_GEAR_HEIGHT + distToAim * Math.tan(AIRLINER_GLIDESLOPE_DEG * RAD);

  const speed = AIRLINER_APPROACH_SPEED;
  // On a 3° glide slope with Flaps 30, a 787 holds ~+1.5° pitch attitude (4.5° AoA).
  const pitchDeg = 1.2;
  const pathRad = -AIRLINER_GLIDESLOPE_DEG * RAD;
  const yawRad = rwy.headingDeg * RAD;
  const horizSpeed = speed * Math.cos(pathRad);

  return {
    x,
    y,
    z,
    yawDeg: rwy.headingDeg,
    pitchDeg,
    bankDeg: 0,
    speed,
    vx: (Math.sin(yawRad) * horizSpeed) / rwy.sx,
    vy: speed * Math.sin(pathRad),
    vz: (-Math.cos(yawRad) * horizSpeed) / rwy.sy,
    phase: 'flying',
    throttle: 0.44,
    engineN1: 0.44,
    flaps: 30,
    flapsDeploy: 1,
    gearDown: true,
    gearDeploy: 1,
    spoilers: 0,
    reverser: 0,
    aileron: 0,
    elevator: 0,
    rudder: 0,
    stallWarning: false,
    gearWarning: false,
    wheelAgl: Math.max(0, y - (deckY + AIRLINER_GEAR_HEIGHT)),
    verticalSpeedMps: speed * Math.sin(pathRad),
    activeRunwayId: rwy.runwayId,
    touchdown: null,
    justTouchedDown: false,
    gearSquat: 0,
    fanPhase: 0,
    cameraMode,
    assistEnabled,
    runwayRemainingM: rwy.length,
    cruiseWarp: false,
    anchoredDeckY: deckY,
    anchoredRunwayId: rwy.runwayId,
    gLoad: 1.0,
    aoaDeg: 4.2,
    machNumber: speed / isaSpeedOfSoundMps(y),
    wingFlex: 1.02,
    wingFlexVel: 0,
    gearSquatVel: 0,
    noseGearDown: false,
    justNoseTouchedDown: false,
    cameraShake: 0,
    rolloutRumble: 0,
    gpwsCalloutM: null,
    controlSmoothX: 0,
    controlSmoothY: 0,
    rollRateDeg: 0,
    pitchRateDeg: 0,
    yawRateDeg: 0,
    sideslipDeg: 0,
    sideslipVelDeg: 0,
    flightPathPitchDeg: -AIRLINER_GLIDESLOPE_DEG,
    flightPathYawDeg: rwy.headingDeg,
    turbulencePhase: 0,
  };
}

/**
 * Spawn the airliner configured and stabilized on a classic 3° final approach to Itami Airport
 * (default Runway 32L, 3000 m, flying NW over Osaka city and Senrigawa embankment).
 */
export function createItamiApproachState(
  ground: (x: number, z: number) => number,
  runwayId: 'itm-32L' | 'itm-32R' = 'itm-32L',
  distBeforeThresholdM = AIRLINER_FINAL_DIST_M,
  assistEnabled = false,
  cameraMode: AirlinerCameraMode = 'chase',
  options?: RunwayElevationOptions,
): AirlinerFlightState {
  return createRunwayApproachState(ground, runwayId, distBeforeThresholdM, assistEnabled, cameraMode, options);
}

/** Line up the airliner for takeoff from its current stopped runway position (or reset to threshold if near end). */
export function beginAirlinerTakeoff(
  state: AirlinerFlightState,
  ground: (x: number, z: number) => number,
  options?: RunwayElevationOptions,
): AirlinerFlightState {
  const rwy = getRunwayFrame(state.activeRunwayId ?? 'itm-32L');
  const dxM = (state.x - rwy.startX) * rwy.sx;
  const dzM = (state.z - rwy.startZ) * rwy.sy;
  const along = dxM * rwy.ux + dzM * rwy.uz;
  const remaining = rwy.length - along;

  // If less than 1,100 m of runway remains ahead, line up cleanly at the threshold for a full takeoff run.
  if (remaining < 1100 || along < -20) {
    const startAlong = 95;
    state.x = rwy.startX + (rwy.ux * startAlong) / rwy.sx;
    state.z = rwy.startZ + (rwy.uz * startAlong) / rwy.sy;
    const deckY = resolveRunwayGroundElevation(state.x, state.z, rwy, ground, options).elevationM + rwy.deckOffset;
    state.y = deckY + AIRLINER_GEAR_HEIGHT;
    state.yawDeg = rwy.headingDeg;
    state.runwayRemainingM = rwy.length - startAlong;
    state.anchoredDeckY = deckY;
    state.anchoredRunwayId = rwy.runwayId;
  }

  state.phase = 'takeoff';
  state.flaps = 15;
  state.gearDown = true;
  state.gearDeploy = 1;
  state.throttle = 1.0;
  state.spoilers = 0;
  state.reverser = 0;
  state.bankDeg = 0;
  state.pitchDeg = 0;
  state.touchdown = null;
  state.justTouchedDown = false;
  state.justNoseTouchedDown = false;
  state.noseGearDown = true;
  state.gpwsCalloutM = null;
  state.gearSquatVel = 0;
  state.gLoad = 1.0;
  state.aoaDeg = 0;
  state.controlSmoothX = 0;
  state.controlSmoothY = 0;
  state.rollRateDeg = 0;
  state.pitchRateDeg = 0;
  state.yawRateDeg = 0;
  state.sideslipDeg = 0;
  state.sideslipVelDeg = 0;
  state.flightPathPitchDeg = 0;
  state.flightPathYawDeg = state.yawDeg;
  return state;
}

function computeAirlinerBoundsTurnBack(
  x: number,
  z: number,
  yawDeg: number,
  bounds: Box,
): { steer: number; weight: number } {
  const minX = bounds[0] + AIRLINER_BOUNDS_MARGIN;
  const maxX = bounds[2] - AIRLINER_BOUNDS_MARGIN;
  const minZ = bounds[1] + AIRLINER_BOUNDS_MARGIN;
  const maxZ = bounds[3] - AIRLINER_BOUNDS_MARGIN;
  const zone = Math.min(AIRLINER_BOUNDS_TURN_ZONE, Math.max(300, Math.min(maxX - minX, maxZ - minZ) * 0.25));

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
  if (Math.abs(Math.abs(delta) - 180) < 1) delta = 180;
  const steer = clamp(delta / 42, -1, 1);
  const proximity = clamp(mag, 0, 1);
  const headingWeight = 1 - smooth01(inwardDot, -0.2, 0.55);
  return { steer, weight: clamp(proximity * headingWeight * 1.2, 0, 1) };
}

function patchGuidanceDeck(
  state: AirlinerFlightState,
  guidance: ApproachGuidance,
  deckY: number,
): ApproachGuidance {
  const delta = deckY - guidance.deckY;
  if (Math.abs(delta) < 1e-4) return guidance;
  const aimY = guidance.aimingWorld.y + delta;
  const wheelAglM = state.y - (deckY + AIRLINER_GEAR_HEIGHT);
  const heightAboveAim = Math.max(0, state.y - aimY);
  const glideSlopeAngleDeg = Math.atan2(heightAboveAim, guidance.distToAimingM) / RAD;
  const glideSlopeDots = clamp((glideSlopeAngleDeg - AIRLINER_GLIDESLOPE_DEG) / 0.35, -2.5, 2.5);
  return {
    ...guidance,
    deckY,
    wheelAglM,
    glideSlopeAngleDeg,
    glideSlopeDots,
    papiWhiteLeftToRight: computePapiLights(glideSlopeAngleDeg),
    aimingWorld: {
      x: guidance.aimingWorld.x,
      y: aimY,
      z: guidance.aimingWorld.z,
    },
  };
}

/** Read-only view of guidance using the state's currently anchored deck elevation (without advancing dt). */
function withAnchoredDeck(
  state: AirlinerFlightState,
  guidance: ApproachGuidance | null,
): ApproachGuidance | null {
  if (!guidance) return null;
  if (state.anchoredRunwayId === guidance.runway.runwayId && Number.isFinite(state.anchoredDeckY)) {
    return patchGuidanceDeck(state, guidance, state.anchoredDeckY as number);
  }
  return guidance;
}

/**
 * Smoothly reconcile `state.anchoredDeckY` toward real DEM arrival once per simulation step so
 * neither runway guidance nor aircraft altitude jumps when delayed DEM streams in.
 */
function reconcileAnchoredDeck(
  state: AirlinerFlightState,
  guidance: ApproachGuidance | null,
  dt: number,
): { guidance: ApproachGuidance | null; deckDelta: number } {
  if (!guidance) return { guidance: null, deckDelta: 0 };
  const rwyId = guidance.runway.runwayId;
  const targetDeckY = guidance.deckY;
  if (state.anchoredRunwayId !== rwyId || !Number.isFinite(state.anchoredDeckY)) {
    state.anchoredRunwayId = rwyId;
    state.anchoredDeckY = targetDeckY;
    return { guidance, deckDelta: 0 };
  }
  const prevDeckY = state.anchoredDeckY as number;
  const err = targetDeckY - prevDeckY;
  if (Math.abs(err) < 1e-4) {
    state.anchoredDeckY = targetDeckY;
    return { guidance, deckDelta: targetDeckY - prevDeckY };
  }
  const alpha = 1 - Math.exp(-3.5 * dt);
  const maxStep = 6.0 * dt;
  const step = clamp(err * alpha, -maxStep, maxStep);
  const nextDeckY = prevDeckY + step;
  state.anchoredDeckY = nextDeckY;
  return {
    guidance: patchGuidanceDeck(state, guidance, nextDeckY),
    deckDelta: step,
  };
}

/**
 * Predict the airliner's streaming focus for wide high-altitude cruise prefetch vs early
 * pre-descent & approach runway prioritization.
 * - High-altitude cruise (`aglM > 900 && !descending && !onApproach`): `priority: 'cruise'`,
 *   projecting `clamp(speed * fetchTimeSec, 800, 14000)` m forward along the cruise corridor.
 * - Pre-descent & approach (`onApproach || descentPhase || aglM <= 900`): `priority: 'descent-runway'`,
 *   biasing `(focusWx, focusWz)` smoothly onto the target runway threshold & touchdown city blocks
 *   before final descent begins so runway + buildings + colliders are ready before touchdown.
 */
export function computeAirlinerStreamFocus(
  state: AirlinerFlightState,
  fetchTimeSec = 3.5,
  options?: AirlinerStreamFocusOptions,
): FlightStreamFocus {
  const safeX = Number.isFinite(state.x) ? state.x : 0;
  const safeY = Number.isFinite(state.y) ? state.y : 1000;
  const safeZ = Number.isFinite(state.z) ? state.z : 0;
  const safeSpeed = Number.isFinite(state.speed) ? Math.max(0, state.speed) : AIRLINER_CRUISE_SPEED;
  const safeFetchSec = Number.isFinite(fetchTimeSec) ? clamp(fetchTimeSec, 0.5, 25) : 3.5;
  const rawLookaheadM = clamp(safeSpeed * safeFetchSec, 800, 14000);
  const yawDeg = wrapAngle360(Number.isFinite(state.yawDeg) ? state.yawDeg : 0);
  const yawRad = yawDeg * RAD;
  const baseFwdX = Math.sin(yawRad);
  const baseFwdZ = -Math.cos(yawRad);
  const { sx, sy } = metricScaleAtZ(safeZ);

  const aglM =
    typeof options?.groundY === 'number' && Number.isFinite(options.groundY)
      ? Math.max(0, safeY - options.groundY)
      : Number.isFinite(state.wheelAgl)
        ? Math.max(0, state.wheelAgl)
        : Math.max(0, safeY);

  const vertSpeed = Number.isFinite(state.verticalSpeedMps)
    ? state.verticalSpeedMps
    : Number.isFinite(state.vy)
      ? state.vy
      : 0;
  const sinkRateMps = -vertSpeed;
  const pitchDeg = Number.isFinite(state.pitchDeg) ? state.pitchDeg : 0;
  const bankDeg = clamp(Number.isFinite(state.bankDeg) ? state.bankDeg : 0, -AIRLINER_BANK_MAX_DEG, AIRLINER_BANK_MAX_DEG);
  const onGround = state.phase === 'rollout' || state.phase === 'stopped' || state.phase === 'takeoff';

  // Resolve active / planned target runway, or discover an aligned runway within 25 km ahead.
  const explicitRunwayId =
    options?.targetRunwayId ?? state.activeRunwayId ?? options?.flightPlan?.destRunwayId ?? null;
  let targetRwy = findRunwayFrame(explicitRunwayId);
  if (!targetRwy) {
    let bestScore = Infinity;
    for (let i = 0; i < RUNWAY_APPROACH_FRAMES.length; i++) {
      const r = RUNWAY_APPROACH_FRAMES[i];
      const dxMid = (safeX - r.midX) * r.sx;
      const dzMid = (safeZ - r.midZ) * r.sy;
      const distSq = dxMid * dxMid + dzMid * dzMid;
      if (distSq > 25_000 * 25_000) continue;
      const dxS = (safeX - r.startX) * r.sx;
      const dzS = (safeZ - r.startZ) * r.sy;
      const along = dxS * r.ux + dzS * r.uz;
      const across = dxS * r.rx + dzS * r.rz;
      const headingErr = Math.abs(wrapAngle180(yawDeg - r.headingDeg));
      if (along < -25000 || along > r.length + 200 || headingErr > 45) continue;
      if (Math.abs(across) > Math.max(1200, Math.abs(along) * 0.45 + 600)) continue;
      const score = Math.max(0, -along) + Math.abs(across) * 2 + headingErr * 30;
      if (score < bestScore) {
        bestScore = score;
        targetRwy = r;
      }
    }
  }

  let alongM = 0;
  let distToTargetM = Infinity;
  let toTargetDxM = 0;
  let toTargetDzM = 0;
  let towardDot = -1;
  let targetRwyUsable = false;

  if (targetRwy) {
    const dxS = (safeX - targetRwy.startX) * targetRwy.sx;
    const dzS = (safeZ - targetRwy.startZ) * targetRwy.sy;
    alongM = dxS * targetRwy.ux + dzS * targetRwy.uz;
    const desiredAlong =
      alongM <= targetRwy.length
        ? clamp(Math.max(250, alongM + 800), 250, Math.max(250, targetRwy.length - 100))
        : alongM + 800;
    const focusX = targetRwy.startX + (targetRwy.ux * desiredAlong) / targetRwy.sx;
    const focusZ = targetRwy.startZ + (targetRwy.uz * desiredAlong) / targetRwy.sy;
    toTargetDxM = (focusX - safeX) * sx;
    toTargetDzM = (focusZ - safeZ) * sy;
    distToTargetM = Math.hypot(toTargetDxM, toTargetDzM);
    towardDot = distToTargetM > 1 ? (toTargetDxM * baseFwdX + toTargetDzM * baseFwdZ) / distToTargetM : 1;
    // Ignore stale activeRunwayId when far away or flying away past the runway.
    targetRwyUsable =
      onGround ||
      (alongM <= targetRwy.length &&
        distToTargetM <= 35_000 &&
        (towardDot > 0.2 || distToTargetM < 5000));
  }

  const onApproach = Boolean(
    targetRwy &&
      targetRwyUsable &&
      (onGround ||
        (aglM <= 2600 &&
          (distToTargetM <= 20_000 ||
            (state.activeRunwayId === targetRwy.runwayId && distToTargetM <= 30_000)))),
  );
  const descentPhase =
    onGround ||
    sinkRateMps > 2.5 ||
    pitchDeg < -2.5 ||
    Boolean(state.gearDown) ||
    state.flaps > 0 ||
    (Number.isFinite(state.flapsDeploy) && state.flapsDeploy > 0.1) ||
    Boolean(options?.flightPlan?.todActive);

  const isCruise = aglM > 900 && !descentPhase && !onApproach;
  const priority: FlightStreamFocus['priority'] = isCruise ? 'cruise' : 'descent-runway';

  // Gentle turn lead along curved cruise path when banked, identical to straight heading at bank = 0.
  const bankRad = bankDeg * RAD;
  const yawRateRad = clamp(((9.81 * Math.tan(bankRad)) / Math.max(48, safeSpeed)) * 1.45, -24 * RAD, 24 * RAD);
  const leadAngle = 0.5 * clamp(yawRateRad * safeFetchSec, -35 * RAD, 35 * RAD);
  const cruiseYaw = yawRad + leadAngle;
  const cruiseFwdX = Math.sin(cruiseYaw);
  const cruiseFwdZ = -Math.cos(cruiseYaw);

  let dxM = cruiseFwdX * rawLookaheadM;
  let dzM = cruiseFwdZ * rawLookaheadM;
  let blendedWithRunway = false;

  if (!isCruise && targetRwy && targetRwyUsable) {
    blendedWithRunway = true;
    // Keep runway focus vector within [800, 14000] true metres:
    // if near the far end of the runway, extend forward along runway heading to 800 m;
    // if further than 14 km out during early pre-descent, cap at 14 km toward the threshold.
    let rwyVecX = toTargetDxM;
    let rwyVecZ = toTargetDzM;
    if (distToTargetM < 800) {
      rwyVecX = targetRwy.ux * 800;
      rwyVecZ = targetRwy.uz * 800;
    } else if (distToTargetM > 14000) {
      const scale = 14000 / distToTargetM;
      rwyVecX *= scale;
      rwyVecZ *= scale;
    }

    const rwyWeight = onGround
      ? 1
      : clamp(1 - smooth01(distToTargetM, 8000, 28000), onApproach ? 0.45 : 0.25, 1);
    dxM = dxM * (1 - rwyWeight) + rwyVecX * rwyWeight;
    dzM = dzM * (1 - rwyWeight) + rwyVecZ * rwyWeight;
  }

  let lookaheadM: number;
  let fwdX: number;
  let fwdZ: number;
  if (!blendedWithRunway) {
    fwdX = cruiseFwdX;
    fwdZ = cruiseFwdZ;
    lookaheadM = rawLookaheadM;
  } else {
    const mag = Math.hypot(dxM, dzM);
    if (mag > 1e-4) {
      fwdX = dxM / mag;
      fwdZ = dzM / mag;
      lookaheadM = clamp(mag, 800, 14000);
      if (Math.abs(lookaheadM - mag) > 1e-6) {
        dxM = fwdX * lookaheadM;
        dzM = fwdZ * lookaheadM;
      }
    } else {
      fwdX = baseFwdX;
      fwdZ = baseFwdZ;
      lookaheadM = rawLookaheadM;
      dxM = fwdX * lookaheadM;
      dzM = fwdZ * lookaheadM;
    }
  }

  return {
    focusWx: safeX + dxM / sx,
    focusWz: safeZ + dzM / sy,
    fwdX,
    fwdZ,
    priority,
    lookaheadM,
  };
}

/**
 * Step simplified but believable Boeing 787-8 flight dynamics, Itami/Kansai runway approach,
 * optional landing assist, touchdown detection, rollout braking, and takeoff.
 */
export function stepAirlinerFlight(
  state: AirlinerFlightState,
  input: AirlinerFlightInput,
  dtSec: number,
  surfaceHeight: (x: number, z: number) => number,
  groundHeight: (x: number, z: number) => number = surfaceHeight,
  bounds: Box = DEFAULT_AIRLINER_BOUNDS,
  collider?: BuildingColliderQuery,
  options?: RunwayElevationOptions,
): { state: AirlinerFlightState; guidance: ApproachGuidance | null } {
  const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
  state.justTouchedDown = false;
  state.justNoseTouchedDown = false;
  state.gpwsCalloutM = null;
  state.collisionBump = 0;
  if (!Number.isFinite(state.gLoad)) state.gLoad = 1.0;
  if (!Number.isFinite(state.aoaDeg)) state.aoaDeg = state.phase === 'flying' ? 2.5 : 0;
  if (!Number.isFinite(state.wingFlex)) state.wingFlex = state.phase === 'flying' ? 1.0 : -0.18;
  if (!Number.isFinite(state.wingFlexVel)) state.wingFlexVel = 0;
  if (!Number.isFinite(state.gearSquatVel)) state.gearSquatVel = 0;
  if (typeof state.noseGearDown !== 'boolean') {
    state.noseGearDown = state.phase === 'stopped' || state.phase === 'takeoff';
  }
  if (!Number.isFinite(state.cameraShake)) state.cameraShake = 0;
  if (!Number.isFinite(state.rolloutRumble)) state.rolloutRumble = 0;
  if (!Number.isFinite(state.controlSmoothX)) state.controlSmoothX = 0;
  if (!Number.isFinite(state.controlSmoothY)) state.controlSmoothY = 0;
  if (!Number.isFinite(state.rollRateDeg)) state.rollRateDeg = 0;
  if (!Number.isFinite(state.pitchRateDeg)) state.pitchRateDeg = 0;
  if (!Number.isFinite(state.yawRateDeg)) state.yawRateDeg = 0;
  if (!Number.isFinite(state.sideslipDeg)) state.sideslipDeg = 0;
  if (!Number.isFinite(state.sideslipVelDeg)) state.sideslipVelDeg = 0;
  if (!Number.isFinite(state.flightPathPitchDeg)) {
    state.flightPathPitchDeg = state.speed > 5
      ? Math.asin(clamp(state.vy / state.speed, -1, 1)) / RAD
      : state.pitchDeg;
  }
  if (!Number.isFinite(state.flightPathYawDeg)) state.flightPathYawDeg = state.yawDeg;
  if (!Number.isFinite(state.turbulencePhase)) state.turbulencePhase = 0;
  if (!Number.isFinite(state.machNumber)) {
    state.machNumber = Math.max(0, state.speed) / isaSpeedOfSoundMps(state.y);
  }
  if (dt <= 0) {
    const rawG = findBestRunwayGuidance(state, groundHeight, state.activeRunwayId, options);
    return { state, guidance: withAnchoredDeck(state, rawG) };
  }

  const rawSteerX = Number.isFinite(input.steerX) ? clamp(input.steerX, -1, 1) : 0;
  const rawSteerY = Number.isFinite(input.steerY) ? clamp(input.steerY, -1, 1) : 0;
  const smoothX = (state.controlSmoothX as number) + (rawSteerX - (state.controlSmoothX as number)) * (1 - Math.exp(-11 * dt));
  const smoothY = (state.controlSmoothY as number) + (rawSteerY - (state.controlSmoothY as number)) * (1 - Math.exp(-10 * dt));
  state.controlSmoothX = Math.abs(smoothX) < 1e-4 && rawSteerX === 0 ? 0 : smoothX;
  state.controlSmoothY = Math.abs(smoothY) < 1e-4 && rawSteerY === 0 ? 0 : smoothY;
  const ctrlSteerX = state.controlSmoothX;
  const ctrlSteerY = state.controlSmoothY;

  const assist = Boolean(input.assist ?? state.assistEnabled);
  state.assistEnabled = assist;
  if (typeof input.cruiseWarp === 'boolean') {
    state.cruiseWarp = input.cruiseWarp;
  }
  const cruiseWarp = Boolean(state.cruiseWarp);
  const braking = Boolean(input.brake);
  const localScale = metricScaleAtZ(state.z);
  const prevPitchDeg = state.pitchDeg;

  // Throttle input
  if (typeof input.throttleSet === 'number' && Number.isFinite(input.throttleSet)) {
    state.throttle = clamp(input.throttleSet, 0, 1);
  } else {
    const tRate = 0.55;
    if (input.throttleUp) state.throttle = clamp(state.throttle + tRate * dt, 0, 1);
    if (input.throttleDown) state.throttle = clamp(state.throttle - tRate * dt, 0, 1);
  }

  // Smooth mechanical actuators: flaps, gear, engine N1 spool (with authentic reverse-thrust surge), turbofan spin
  const targetFlaps = state.flaps === 30 ? 1 : state.flaps === 15 ? 0.5 : 0;
  state.flapsDeploy += clamp(targetFlaps - state.flapsDeploy, -0.28 * dt, 0.28 * dt);
  const targetGear = state.gearDown ? 1 : 0;
  state.gearDeploy += clamp(targetGear - state.gearDeploy, -0.34 * dt, 0.34 * dt);

  let targetN1: number;
  let n1Rate = 1.9;
  if (state.phase === 'stopped') {
    targetN1 = 0.18;
    n1Rate = 1.7;
  } else if (state.phase === 'rollout' && state.reverser > 0.25 && state.speed > 24) {
    const speedTaper = smooth01(state.speed, 24, 36);
    const revN1 = 0.22 + (0.04 + 0.52 * state.reverser) * speedTaper;
    targetN1 = Math.max(0.22, state.throttle, revN1);
    n1Rate = targetN1 > state.engineN1 ? 3.2 : 2.2;
  } else {
    targetN1 = Math.max(0.22, state.throttle);
    // Authentic high-bypass GEnx-1B spool inertia: heavier low-RPM core spool-up from idle, brisk mid-to-TOGA authority
    n1Rate = targetN1 > state.engineN1
      ? 1.45 + 1.55 * smooth01(state.engineN1, 0.26, 0.68)
      : 1.75;
  }
  state.engineN1 += (targetN1 - state.engineN1) * (1 - Math.exp(-n1Rate * dt));
  state.fanPhase = (state.fanPhase + (14 + state.engineN1 * 48) * dt) % (Math.PI * 2);
  state.turbulencePhase = ((state.turbulencePhase as number) + dt) % 10000;

  const rawGuidance = findBestRunwayGuidance(state, groundHeight, state.activeRunwayId, options);
  const guidance = withAnchoredDeck(state, rawGuidance);
  if (guidance && (guidance.inApproachCone || guidance.overRunway)) {
    state.activeRunwayId = guidance.runway.runwayId;
  }

  // Evaluate coherent altitude-sheared wind & weather-modulated turbulence (zero GC via scratch)
  const wind = evaluateAirlinerWind(
    state.x,
    state.y,
    state.z,
    state.turbulencePhase as number,
    input.weatherRain ?? 0,
    input.weatherSnow ?? 0,
    input.cloudVeil ?? 0,
    _windScratch,
  );
  state.windDirDeg = wind.dirDeg;
  state.windSpeedKt = wind.speedKt;
  const refHdg = guidance ? guidance.runway.headingDeg : state.yawDeg;
  state.crosswindKt = Math.sin((wind.dirDeg - refHdg) * RAD) * wind.speedKt;
  state.turbulenceLevel = wind.turbLevel;

  const prevX = state.x;
  const prevY = state.y;
  const prevZ = state.z;

  // ── 1. STOPPED ON RUNWAY ──────────────────────────────────────────────────
  if (state.phase === 'stopped') {
    const reconciled = reconcileAnchoredDeck(state, rawGuidance, dt);
    if (reconciled.guidance && Math.abs(reconciled.deckDelta) > 1e-6) {
      state.y += reconciled.deckDelta;
    }
    state.speed = 0;
    state.vx = 0;
    state.vy = 0;
    state.vz = 0;
    state.verticalSpeedMps = 0;
    state.bankDeg *= Math.exp(-6 * dt);
    state.pitchDeg *= Math.exp(-6 * dt);
    state.spoilers *= Math.exp(-2.5 * dt);
    state.reverser *= Math.exp(-3.0 * dt);
    const oleoStop = stepDampedSpring(state.gearSquat, state.gearSquatVel as number, 0.36, 8.5, 0.85, dt);
    state.gearSquat = clamp(oleoStop.value, 0, 1);
    state.gearSquatVel = oleoStop.value <= 0 || oleoStop.value >= 1 ? 0 : oleoStop.velocity;
    if (reconciled.guidance) {
      const stopDeckY = reconciled.guidance.overRunway
        ? reconciled.guidance.deckY
        : resolveRunwayGroundElevation(state.x, state.z, reconciled.guidance.runway, groundHeight, options).elevationM +
          reconciled.guidance.runway.deckOffset;
      state.y = stopDeckY + AIRLINER_GEAR_HEIGHT + 0.14 - state.gearSquat * 0.22;
    }
    const wfStop = stepDampedSpring(state.wingFlex as number, state.wingFlexVel as number, -0.18, 7.8, 0.38, dt);
    state.wingFlex = clamp(wfStop.value, -0.85, 2.35);
    state.wingFlexVel = wfStop.velocity;
    state.noseGearDown = true;
    state.gLoad = 1.0 + ((state.gLoad as number) - 1.0) * Math.exp(-6 * dt);
    state.aoaDeg = 0;
    state.machNumber = 0;
    state.rolloutRumble = 0;
    state.cameraShake = (state.cameraShake as number) * Math.exp(-7 * dt);
    state.stallWarning = false;
    state.gearWarning = false;
    state.aileron *= Math.exp(-6 * dt);
    state.elevator *= Math.exp(-6 * dt);
    state.rudder *= Math.exp(-6 * dt);
    state.rollRateDeg = 0;
    state.pitchRateDeg = 0;
    state.yawRateDeg = 0;
    state.sideslipDeg = 0;
    state.sideslipVelDeg = 0;
    state.flightPathPitchDeg = 0;
    state.flightPathYawDeg = state.yawDeg;
    if (input.throttleUp || state.throttle > 0.55) {
      beginAirlinerTakeoff(state, groundHeight, options);
    }
    state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
    return { state, guidance: reconciled.guidance };
  }

  // ── 2. ROLLOUT AFTER TOUCHDOWN ────────────────────────────────────────────
  if (state.phase === 'rollout') {
    const rwy = guidance?.runway ?? getRunwayFrame(state.activeRunwayId ?? 'itm-32L');
    const gNow = withAnchoredDeck(state, evaluateRunwayGuidance(state, rwy, groundHeight, options))!;
    state.runwayRemainingM = Math.max(0, rwy.length - gNow.alongM);

    // Touch-and-go if pilot pushes full throttle early in rollout
    if (state.throttle > 0.78 && !braking && state.runwayRemainingM > 900) {
      state.phase = 'takeoff';
      state.flaps = 15;
      state.spoilers = 0;
      state.reverser = 0;
      return { state, guidance: gNow };
    }

    // Spoilers & thrust reversers deploy on touchdown
    state.spoilers += (1 - state.spoilers) * (1 - Math.exp(-7 * dt));
    const revTarget = state.speed > 26 && (braking || state.throttle < 0.15) ? 1 : 0;
    state.reverser += (revTarget - state.reverser) * (1 - Math.exp(-5 * dt));

    // Nose wheel lowers smoothly onto runway; wings stay level
    state.bankDeg *= Math.exp(-9 * dt);
    state.pitchDeg += (0 - state.pitchDeg) * (1 - Math.exp(-2.4 * dt));
    if (!state.noseGearDown && state.pitchDeg < 1.2) {
      state.noseGearDown = true;
      state.justNoseTouchedDown = true;
      state.gearSquatVel = (state.gearSquatVel as number) + 1.15;
      state.cameraShake = Math.max(state.cameraShake as number, 0.24);
    }

    // 2nd-order damped oleo strut compression & rebound onto static ground weight (zero airborne bounce)
    const staticSquat = 0.42 + (1 - clamp(state.speed / 75, 0, 1)) * 0.06;
    const oleoRoll = stepDampedSpring(state.gearSquat, state.gearSquatVel as number, staticSquat, 9.2, 0.72, dt);
    state.gearSquat = clamp(oleoRoll.value, 0, 1);
    state.gearSquatVel = oleoRoll.value <= 0 || oleoRoll.value >= 1 ? 0 : oleoRoll.velocity;

    // 2nd-order aeroelastic wing droop & damped rebound on touchdown/rollout
    const rollFlexTarget = -0.18 + clamp(state.speed / 85, 0, 1) * (1 - state.spoilers * 0.85) * 0.22;
    const wfRoll = stepDampedSpring(state.wingFlex as number, state.wingFlexVel as number, rollFlexTarget, 7.8, 0.34, dt);
    state.wingFlex = clamp(wfRoll.value, -0.85, 2.35);
    state.wingFlexVel = wfRoll.velocity;

    // Nosewheel / rudder steering + optional gentle centerline tracking when on a runway
    let steer = ctrlSteerX;
    if (assist && gNow.overRunway && Math.abs(rawSteerX) < 0.2) {
      const headingFix = clamp(-gNow.headingErrDeg / 18, -0.5, 0.5);
      const centerFix = clamp(-gNow.acrossM / 22, -0.45, 0.45);
      steer = clamp(headingFix + centerFix, -0.6, 0.6);
    }
    const steerRate = steer * clamp(state.speed * 0.22, 2, 11);
    state.yawDeg = wrapAngle360(state.yawDeg + steerRate * dt);
    state.rudder += (steer - state.rudder) * (1 - Math.exp(-8 * dt));
    state.aileron *= Math.exp(-8 * dt);
    state.elevator += (ctrlSteerY * 0.4 - state.elevator) * (1 - Math.exp(-8 * dt));

    // Autobrake (medium) + manual brake + aerodynamic drag + thrust reversers
    const aeroDecel = 0.00032 * state.speed * state.speed;
    const autoBrake = gNow.overRunway ? 2.35 : 3.4;
    const manualBrake = braking ? 3.9 : 0;
    const revDecel = state.reverser * 2.1;
    // Extra emergency braking if approaching runway end
    const endBrake = gNow.overRunway && state.runwayRemainingM < 280 ? 5.0 : 0;
    const decel = aeroDecel + autoBrake + manualBrake + revDecel + endBrake;
    state.speed = Math.max(0, state.speed - decel * dt);

    const yawRad = state.yawDeg * RAD;
    state.x += (Math.sin(yawRad) * state.speed * dt) / rwy.sx;
    state.z += (-Math.cos(yawRad) * state.speed * dt) / rwy.sy;

    // Keep smoothly anchored to runway or airfield surface elevation (jump-free on delayed DEM arrival)
    const gAfterRaw = evaluateRunwayGuidance(state, rwy, groundHeight, options);
    const gAfter = reconcileAnchoredDeck(state, gAfterRaw, dt).guidance!;
    const rollDeckY = gAfter.overRunway
      ? gAfter.deckY
      : resolveRunwayGroundElevation(state.x, state.z, rwy, groundHeight, options).elevationM + rwy.deckOffset;
    state.y = rollDeckY + AIRLINER_GEAR_HEIGHT + 0.14 - state.gearSquat * 0.22;
    state.wheelAgl = 0;
    state.vx = (state.x - prevX) / dt;
    state.vy = 0;
    state.vz = (state.z - prevZ) / dt;
    state.verticalSpeedMps = 0;
    state.gLoad = 1.0 + ((state.gLoad as number) - 1.0) * Math.exp(-6 * dt);
    state.aoaDeg = clamp(state.pitchDeg, -4, 18);
    state.machNumber = state.speed / isaSpeedOfSoundMps(state.y);
    const speedNorm = smooth01(state.speed, 3, 68);
    state.rolloutRumble = clamp(
      speedNorm * (0.38 + state.reverser * 0.36 + state.spoilers * 0.16 + (braking ? 0.14 : 0)),
      0,
      1,
    );
    const prevShake = (state.cameraShake as number) * Math.exp(-4.2 * dt);
    state.cameraShake = clamp(Math.max(prevShake, state.rolloutRumble * 0.48), 0, 1);
    state.stallWarning = false;
    state.gearWarning = false;
    state.runwayRemainingM = Math.max(0, rwy.length - gAfter.alongM);

    if (state.speed < 0.6 || (gAfter.overRunway && gAfter.alongM >= rwy.length - 65)) {
      state.speed = 0;
      state.phase = 'stopped';
      state.noseGearDown = true;
      state.rolloutRumble = 0;
    }
    state.rollRateDeg = 0;
    state.pitchRateDeg = 0;
    state.yawRateDeg = steerRate;
    state.sideslipDeg = 0;
    state.sideslipVelDeg = 0;
    state.flightPathPitchDeg = 0;
    state.flightPathYawDeg = state.yawDeg;
    state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
    return { state, guidance: gAfter };
  }

  // ── 3. TAKEOFF ROLL ───────────────────────────────────────────────────────
  if (state.phase === 'takeoff') {
    const rwy = guidance?.runway ?? getRunwayFrame(state.activeRunwayId ?? 'itm-32L');
    const gNow = withAnchoredDeck(state, evaluateRunwayGuidance(state, rwy, groundHeight, options))!;
    state.runwayRemainingM = Math.max(0, rwy.length - gNow.alongM);

    state.spoilers *= Math.exp(-8 * dt);
    state.reverser *= Math.exp(-8 * dt);
    state.bankDeg *= Math.exp(-8 * dt);
    state.throttle = Math.max(state.throttle, 0.92);

    // Track centerline gently during takeoff roll
    let steer = ctrlSteerX;
    if (Math.abs(rawSteerX) < 0.2) {
      const headingFix = clamp(-gNow.headingErrDeg / 14, -0.5, 0.5);
      const centerFix = clamp(-gNow.acrossM / 20, -0.45, 0.45);
      steer = clamp(headingFix + centerFix, -0.55, 0.55);
    }
    const steerRate = steer * clamp(state.speed * 0.16, 2, 9);
    state.yawDeg = wrapAngle360(state.yawDeg + steerRate * dt);
    state.rudder += (steer - state.rudder) * (1 - Math.exp(-8 * dt));

    const thrustAccel = 4.15 * state.engineN1 - 0.00018 * state.speed * state.speed;
    state.speed = clamp(state.speed + Math.max(0.5, thrustAccel) * dt, 0, AIRLINER_MAX_SPEED);

    const yawRad = state.yawDeg * RAD;
    state.x += (Math.sin(yawRad) * state.speed * dt) / rwy.sx;
    state.z += (-Math.cos(yawRad) * state.speed * dt) / rwy.sy;

    // Rotation at Vr (~74 m/s): pilot pulls up, or gentle auto-rotate near 82 m/s / end of runway
    const canRotate = state.speed >= AIRLINER_ROTATE_SPEED - 6;
    const autoRotate = (assist && state.speed >= AIRLINER_ROTATE_SPEED + 4) || state.runwayRemainingM < 420;
    const rotateCmd = canRotate ? Math.max(ctrlSteerY, autoRotate ? 0.65 : 0) : 0;
    const targetPitch = rotateCmd > 0.08 ? clamp(rotateCmd * 13, 0, 14) : 0;
    state.pitchDeg += (targetPitch - state.pitchDeg) * (1 - Math.exp(-3.4 * dt));
    state.elevator += (rotateCmd - state.elevator) * (1 - Math.exp(-7 * dt));

    const gAfterRaw = evaluateRunwayGuidance(state, rwy, groundHeight, options);
    const gAfter = reconcileAnchoredDeck(state, gAfterRaw, dt).guidance!;
    const squatTargetTo = 0.38 * (1 - smooth01(state.speed, 22, AIRLINER_ROTATE_SPEED));
    const oleoTo = stepDampedSpring(state.gearSquat, state.gearSquatVel as number, squatTargetTo, 9.0, 0.78, dt);
    state.gearSquat = clamp(oleoTo.value, 0, 1);
    state.gearSquatVel = oleoTo.value <= 0 || oleoTo.value >= 1 ? 0 : oleoTo.velocity;
    state.y = gAfter.deckY + AIRLINER_GEAR_HEIGHT + 0.14 - state.gearSquat * 0.22;
    state.wheelAgl = 0;

    // Wings progressively flex upward as lift builds during takeoff roll
    const toFlexTarget =
      -0.18 + smooth01(state.speed, 18, AIRLINER_ROTATE_SPEED) * (0.98 + Math.max(0, state.pitchDeg) * 0.045);
    const wfTo = stepDampedSpring(state.wingFlex as number, state.wingFlexVel as number, toFlexTarget, 7.8, 0.38, dt);
    state.wingFlex = clamp(wfTo.value, -0.85, 2.35);
    state.wingFlexVel = wfTo.velocity;
    state.noseGearDown = state.pitchDeg < 1.2;
    const pitchRateTo = ((state.pitchDeg - prevPitchDeg) * RAD) / Math.max(1e-3, dt);
    state.gLoad = clamp(1.0 + (state.speed * pitchRateTo) / 9.81 * 0.5, 0.85, 1.8);
    state.aoaDeg = clamp(state.pitchDeg, -4, 18);
    state.machNumber = state.speed / isaSpeedOfSoundMps(state.y);
    state.rolloutRumble = clamp(smooth01(state.speed, 4, AIRLINER_ROTATE_SPEED) * 0.42, 0, 1);
    state.cameraShake = clamp(Math.max((state.cameraShake as number) * Math.exp(-5 * dt), state.rolloutRumble * 0.34), 0, 1);

    // Liftoff!
    if (state.speed >= AIRLINER_ROTATE_SPEED - 4 && state.pitchDeg >= 5.5) {
      state.phase = 'flying';
      state.noseGearDown = false;
      state.rolloutRumble = 0;
      state.y += 0.4;
      state.vy = Math.max(4.5, state.speed * Math.sin((state.pitchDeg - 2) * RAD));
      state.flightPathPitchDeg = Math.asin(clamp(state.vy / Math.max(40, state.speed), -0.5, 0.5)) / RAD;
      state.flightPathYawDeg = state.yawDeg;
      state.pitchRateDeg = ((state.pitchDeg - prevPitchDeg) / Math.max(1e-3, dt)) * 0.5;
      state.rollRateDeg = 0;
    }

    state.vx = (state.x - prevX) / dt;
    state.vy = state.phase === 'flying' ? state.vy : 0;
    state.vz = (state.z - prevZ) / dt;
    state.verticalSpeedMps = state.vy;
    state.stallWarning = false;
    state.gearWarning = false;
    state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
    return { state, guidance: gAfter };
  }

  // ── 4. AIRBORNE FLIGHT & APPROACH ─────────────────────────────────────────
  state.reverser *= Math.exp(-6 * dt);
  const oleoAir = stepDampedSpring(state.gearSquat, state.gearSquatVel as number, 0, 8.5, 0.85, dt);
  state.gearSquat = clamp(oleoAir.value, 0, 1);
  state.gearSquatVel = oleoAir.value <= 0 || oleoAir.value >= 1 ? 0 : oleoAir.velocity;
  state.noseGearDown = false;
  state.rolloutRumble = 0;
  const targetSpoilers = braking ? 0.72 : 0;
  state.spoilers += (targetSpoilers - state.spoilers) * (1 - Math.exp(-5 * dt));

  const turnBack = computeAirlinerBoundsTurnBack(state.x, state.z, state.yawDeg, bounds);
  let effectiveSteerX =
    turnBack.weight > 0.01
      ? ctrlSteerX * (1 - turnBack.weight) + turnBack.steer * turnBack.weight
      : ctrlSteerX;
  let effectiveSteerY = ctrlSteerY;

  // Optional landing assist on final approach (gentle, always overridden by strong pilot input)
  const onActiveFinal =
    Boolean(guidance && guidance.inApproachCone && guidance.distToThresholdM < 5500 && guidance.alongM < 650);
  if (assist && onActiveFinal && guidance) {
    if (!state.gearDown && guidance.distToThresholdM < 1800 && guidance.wheelAglM < 160) {
      state.gearDown = true;
    }
    if (Math.abs(rawSteerX) < 0.22 && turnBack.weight < 0.1) {
      const desiredHeading = wrapAngle360(guidance.runway.headingDeg - clamp(guidance.acrossM * 0.08, -14, 14));
      const hErr = wrapAngle180(desiredHeading - state.yawDeg);
      const assistX = clamp(hErr / 26, -0.55, 0.55);
      const blend = 1 - smooth01(Math.abs(rawSteerX), 0.04, 0.22);
      effectiveSteerX = rawSteerX * (1 - blend) + assistX * blend;
    }
    if (Math.abs(rawSteerY) < 0.22) {
      const blend = 1 - smooth01(Math.abs(rawSteerY), 0.04, 0.22);
      const speedRatioNow = clamp((state.speed - 52) / 90, 0, 1);
      const aoaNow = 2.0 + (1 - speedRatioNow) * (2.6 + state.flapsDeploy * 0.7);
      let assistPitchTarget: number;
      if (guidance.wheelAglM < 14 && guidance.alongM > -220) {
        // Gentle flare: hold steady ~-0.85 m/s touchdown sink so wheels always meet the runway without floating up
        const desiredSinkMps = -(0.85 + smooth01(guidance.wheelAglM, 0, 14) * 1.9);
        const desiredPathDeg = Math.asin(clamp(desiredSinkMps / Math.max(45, state.speed), -0.2, -0.01)) / RAD;
        assistPitchTarget = clamp(desiredPathDeg + aoaNow, -2, 6.5);
      } else {
        // Hold 3.0° glideslope gently
        const gsErrM = guidance.wheelAglM - guidance.glideSlopeTargetAglM;
        const desiredPathDeg = clamp(-AIRLINER_GLIDESLOPE_DEG - gsErrM * 0.045, -6.2, 2.5);
        assistPitchTarget = desiredPathDeg + aoaNow;
      }
      const assistY = clamp((assistPitchTarget - state.pitchDeg) / 14, -0.45, 0.45);
      effectiveSteerY = rawSteerY * (1 - blend) + assistY * blend;
    }
    if (!input.throttleUp && !input.throttleDown && input.throttleSet === undefined) {
      const targetSpd = guidance.wheelAglM < 14 ? 66 : AIRLINER_APPROACH_SPEED;
      const spdErr = targetSpd - state.speed;
      state.throttle = clamp(state.throttle + clamp(spdErr * 0.018, -0.25, 0.25) * dt, 0.16, 0.75);
    }
  }

  // Weighty bank/pitch & aerobatic orientation physics:
  // - Assist ON: commercial FBW envelope protection (±35° bank, [-18°, +22°] pitch, smooth upright recovery from any attitude)
  // - Assist OFF: full gimbal-lock-free 3D quaternion aerobatics — unrestricted 360° vertical pitch loops AND 360° rolls!
  const speedRatio = clamp((state.speed - 52) / 90, 0, 1);
  const levelTrimPitch = (1 - speedRatio) * (1.2 + state.flapsDeploy * 1.6);
  const stallSpeed = airlinerStallSpeed(state.flapsDeploy);
  state.stallWarning = state.speed < stallSpeed * 1.12;
  const stallDeficit = Math.max(0, stallSpeed - state.speed);
  const aoaTrimDeg = 2.0 + (1 - speedRatio) * (2.6 + state.flapsDeploy * 0.7);
  const ceilingHeadroom = AIRLINER_CEILING - state.y;

  let flightDirX = 0;
  let flightDirY = 0;
  let flightDirZ = -1;
  let pitchRateRadForG = 0;
  let baseG = 1.0;

  // Coherent multi-frequency atmospheric turbulence scaled by speed & live weather severity
  // (gently damped during Assist ON final flare for precision, full weather feel in Assist OFF)
  const turbT = state.turbulencePhase as number;
  const flareQuiet =
    guidance && guidance.overRunway && guidance.wheelAglM < 25 ? (assist ? 0.20 : 0.48) : 1.0;
  const weatherBoost = 0.85 + wind.turbLevel * (assist ? 0.85 : 1.55);
  const turbAmp = smooth01(state.speed, 45, 165) * flareQuiet * weatherBoost;
  const turbRollGust =
    (Math.sin(turbT * 1.37) * 0.55 + Math.sin(turbT * 2.91 + 1.4) * 0.30 + Math.sin(turbT * 5.3 + 0.6) * 0.15) *
    0.46 *
    turbAmp;
  const turbPitchGust =
    (Math.sin(turbT * 1.13 + 2.1) * 0.55 + Math.sin(turbT * 2.47 + 0.4) * 0.30 + Math.sin(turbT * 4.7 + 1.9) * 0.15) *
    0.20 *
    turbAmp;

  if (assist) {
    // If Assist was just turned ON while inverted or steeply pitched in a loop, slerp quaternion smoothly back upright
    if (isValidQuat(state.quat)) {
      const curBasis = airlinerBasisFromQuat(state.quat);
      if (curBasis.up.y < 0.72 || Math.abs(curBasis.forward.y) > 0.45) {
        const curEuler = yawPitchBankFromBasis(curBasis, state.yawDeg, state.bankDeg);
        const safeTargetQ = quatFromYawPitchBank(
          curEuler.yawDeg,
          clamp(curEuler.pitchDeg, AIRLINER_PITCH_MIN_DEG, AIRLINER_PITCH_MAX_DEG),
          clamp(effectiveSteerX * AIRLINER_BANK_MAX_DEG, -AIRLINER_BANK_MAX_DEG, AIRLINER_BANK_MAX_DEG),
        );
        state.quat = quatSlerp(state.quat, safeTargetQ, 1 - Math.exp(-3.8 * dt));
        const nextEuler = yawPitchBankFromBasis(airlinerBasisFromQuat(state.quat), state.yawDeg, state.bankDeg);
        state.yawDeg = nextEuler.yawDeg;
        state.pitchDeg = nextEuler.pitchDeg;
        state.bankDeg = nextEuler.bankDeg;
        state.rollRateDeg = 0;
        state.pitchRateDeg = 0;
      }
    }

    // 2nd-order wing rotational inertia + aerodynamic roll damping (heavy 228-ton 787-8 mass feel)
    const activeRollCmd = Math.abs(effectiveSteerX) > 0.01;
    const targetBank = activeRollCmd
      ? clamp(effectiveSteerX, -1, 1) * AIRLINER_BANK_MAX_DEG + turbRollGust
      : turbRollGust * 0.6;
    const bankErrNow = wrapAngle180(state.bankDeg - targetBank);
    const omegaRoll = onActiveFinal ? 3.8 : activeRollCmd ? 3.25 : 2.05;
    const zetaRoll = onActiveFinal ? 0.94 : 0.88;
    const rollSpring = stepDampedSpring(bankErrNow, state.rollRateDeg as number, 0, omegaRoll, zetaRoll, dt);
    state.bankDeg = wrapAngle180(targetBank + rollSpring.value);
    state.rollRateDeg = clamp(rollSpring.velocity, -68, 68);
    if (!activeRollCmd && Math.abs(state.bankDeg) < 0.025 && Math.abs(state.rollRateDeg) < 0.05) {
      state.bankDeg = 0;
      state.rollRateDeg = 0;
    }
    if (Math.abs(state.bankDeg) <= AIRLINER_BANK_MAX_DEG + 1) {
      state.bankDeg = clamp(state.bankDeg, -AIRLINER_BANK_MAX_DEG, AIRLINER_BANK_MAX_DEG);
    }

    // Adverse yaw on roll initiation + weathercock Dutch-roll damping (vertical stabilizer restoring force)
    const adverseSlipTarget = clamp(-(state.rollRateDeg as number) * 0.038, -3.5, 3.5);
    const slipSpring = stepDampedSpring(
      state.sideslipDeg as number,
      state.sideslipVelDeg as number,
      adverseSlipTarget,
      2.9,
      0.74,
      dt,
    );
    state.sideslipDeg = clamp(slipSpring.value, -4.5, 4.5);
    state.sideslipVelDeg = clamp(slipSpring.velocity, -20, 20);

    const bankRad = state.bankDeg * RAD;
    const cosBank = Math.cos(bankRad);
    const rawTurnFactor = Math.abs(state.bankDeg) <= AIRLINER_BANK_MAX_DEG + 1
      ? Math.tan(bankRad)
      : Math.sin(bankRad) * (1 + 0.58 * Math.abs(Math.sin(bankRad)));
    const targetYawRateDeg = clamp(((9.81 * rawTurnFactor) / Math.max(48, state.speed)) / RAD * 1.45, -24, 24);
    state.yawRateDeg = (state.yawRateDeg as number) + (targetYawRateDeg - (state.yawRateDeg as number)) * (1 - Math.exp(-5.8 * dt));
    state.yawDeg = wrapAngle360(state.yawDeg + (state.yawRateDeg as number) * dt);

    // 2nd-order pitch inertia + longitudinal static stability
    const bankNoseDrop = -clamp(Math.max(0, Math.abs(state.bankDeg) - 18) * 0.09, 0, 4.5);
    const activePitchCmd = Math.abs(effectiveSteerY) > 0.01;
    let targetPitch = activePitchCmd
      ? clamp(effectiveSteerY, -1, 1) * (effectiveSteerY > 0 ? AIRLINER_PITCH_MAX_DEG : -AIRLINER_PITCH_MIN_DEG) + turbPitchGust
      : levelTrimPitch * Math.max(0, cosBank) + bankNoseDrop + turbPitchGust * 0.5;
    if (stallDeficit > 0) targetPitch -= stallDeficit * 0.85;
    if (ceilingHeadroom < 220 && targetPitch > 0) {
      targetPitch = Math.min(targetPitch, AIRLINER_PITCH_MAX_DEG * smooth01(ceilingHeadroom, 0, 220));
    }
    targetPitch = clamp(targetPitch, AIRLINER_PITCH_MIN_DEG, AIRLINER_PITCH_MAX_DEG);
    const omegaPitch = onActiveFinal ? 3.8 : activePitchCmd ? 2.85 : 1.75;
    const zetaPitch = onActiveFinal ? 0.94 : 0.90;
    const pitchSpring = stepDampedSpring(state.pitchDeg - targetPitch, state.pitchRateDeg as number, 0, omegaPitch, zetaPitch, dt);
    state.pitchDeg = clamp(targetPitch + pitchSpring.value, AIRLINER_PITCH_MIN_DEG, AIRLINER_PITCH_MAX_DEG);
    state.pitchRateDeg = clamp(pitchSpring.velocity, -32, 32);
    if (stallDeficit > 0) state.pitchDeg = clamp(state.pitchDeg - stallDeficit * 0.35 * dt, AIRLINER_PITCH_MIN_DEG, AIRLINER_PITCH_MAX_DEG);
    state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);

    // Separated nose attitude vs inertial flight path vector (true lift lag & flare feel!)
    const bankSinkDeg = (1 - Math.max(-0.35, cosBank)) * 6.5;
    const eqFlightPathDeg = clamp(state.pitchDeg - aoaTrimDeg * Math.max(0, cosBank) - bankSinkDeg, -24, 20);
    const liftRespRate = 2.6 + speedRatio * 2.4 + state.flapsDeploy * 0.9;
    const nextPathPitch =
      (state.flightPathPitchDeg as number) +
      (eqFlightPathDeg - (state.flightPathPitchDeg as number)) * (1 - Math.exp(-liftRespRate * dt));
    state.flightPathPitchDeg = clamp(nextPathPitch, -24, 20);

    // Inertial track heading gently lags nose heading during turns (true lateral airframe momentum)
    const trackErr = wrapAngle180(state.yawDeg - (state.flightPathYawDeg as number));
    const sideForceRate = 6.2 + speedRatio * 2.8;
    state.flightPathYawDeg = wrapAngle360((state.flightPathYawDeg as number) + trackErr * (1 - Math.exp(-sideForceRate * dt)));

    const pathYawRad = (state.flightPathYawDeg as number) * RAD;
    const pathRad = (state.flightPathPitchDeg as number) * RAD;
    flightDirX = Math.sin(pathYawRad) * Math.cos(pathRad);
    flightDirY = Math.sin(pathRad);
    flightDirZ = -Math.cos(pathYawRad) * Math.cos(pathRad);
    baseG = cosBank >= 0.45 ? 1 / cosBank : cosBank * 1.15;
    const prevPathDeg = state.speed > 5 ? Math.asin(clamp(state.vy / state.speed, -1, 1)) / RAD : eqFlightPathDeg;
    const pathPitchRateRad = ((state.flightPathPitchDeg as number) - prevPathDeg) * RAD / Math.max(1e-3, dt);
    pitchRateRadForG = (((state.pitchDeg - prevPitchDeg) * RAD) / Math.max(1e-3, dt)) * 0.65 + clamp(pathPitchRateRad, -0.7, 0.7) * 0.35;
    state.aoaDeg = clamp(state.pitchDeg - (state.flightPathPitchDeg as number), -14, 24);
  } else {
    // Full 3D quaternion aerobatics (Assist OFF) WITH authentic 2nd-order angular inertia & aerodynamic damping:
    // supports unrestricted 360° vertical pitch loops AND 360° barrel/aileron rolls with zero gimbal lock!
    let q: AirlinerQuat = isValidQuat(state.quat)
      ? quatNormalize(state.quat)
      : quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
    let basis = airlinerBasisFromQuat(q);
    const authority = 0.76 + 0.42 * clamp((state.speed - 52) / 100, 0, 1);

    // Commanded body pitch rate (local +X axis) -> filtered through 2nd-order pitch inertia
    const onManualFinalLanding = Boolean(
      guidance &&
      guidance.inApproachCone &&
      guidance.distToThresholdM < 1500 &&
      state.gearDown &&
      basis.up.y > 0.65 &&
      Math.abs(effectiveSteerY) < 0.65,
    );
    let targetPitchRateDeg = 0;
    if (onManualFinalLanding) {
      const curPitch = Math.asin(clamp(basis.forward.y, -1, 1)) / RAD;
      const targetFinalPitch =
        Math.abs(effectiveSteerY) > 0.01
          ? clamp(effectiveSteerY * 24, -18, 22)
          : levelTrimPitch;
      targetPitchRateDeg = clamp((targetFinalPitch - curPitch) * 3.0, -28, 28);
    } else if (Math.abs(effectiveSteerY) > 0.01) {
      targetPitchRateDeg = clamp(effectiveSteerY, -1, 1) * AIRLINER_MANUAL_PITCH_RATE_DEG * authority;
    } else if (basis.up.y > 0.85 && Math.abs(basis.forward.y) < 0.35) {
      const curPitch = Math.asin(clamp(basis.forward.y, -1, 1)) / RAD;
      targetPitchRateDeg = clamp((levelTrimPitch - curPitch) * 1.25, -12, 12) + turbPitchGust * 0.45;
    }
    if (ceilingHeadroom < 220 && basis.forward.y > 0.05) {
      const ceilFactor = 1 - smooth01(ceilingHeadroom, 0, 220);
      targetPitchRateDeg -= ceilFactor * 28 * Math.sign(basis.up.y || 1);
    }
    const pitchInertiaRate = onManualFinalLanding ? 7.2 : 5.4;
    state.pitchRateDeg =
      (state.pitchRateDeg as number) +
      (targetPitchRateDeg - (state.pitchRateDeg as number)) * (1 - Math.exp(-pitchInertiaRate * dt));
    const bodyPitchRateDeg = state.pitchRateDeg as number;

    // Commanded body roll rate (local +Z axis) -> filtered through 2nd-order roll inertia & aerodynamic damping
    let targetRollRateDeg = 0;
    if (turnBack.weight > 0.05) {
      const targetBank = clamp(effectiveSteerX, -1, 1) * 42;
      const bankErr = wrapAngle180(targetBank - state.bankDeg);
      targetRollRateDeg = clamp(bankErr * 3.4, -75, 75);
    } else if (Math.abs(effectiveSteerX) > 0.01) {
      targetRollRateDeg = clamp(effectiveSteerX, -1, 1) * AIRLINER_MANUAL_ROLL_RATE_DEG * authority;
    } else if (basis.up.y > 0.92 && Math.abs(basis.forward.y) < 0.35 && Math.abs(state.bankDeg) < 22) {
      targetRollRateDeg = -state.bankDeg * 0.9 + turbRollGust * 0.55;
    }
    const rollInertiaRate = Math.abs(effectiveSteerX) > 0.01 ? 6.0 : 5.2;
    state.rollRateDeg =
      (state.rollRateDeg as number) +
      (targetRollRateDeg - (state.rollRateDeg as number)) * (1 - Math.exp(-rollInertiaRate * dt));
    const bodyRollRateDeg = state.rollRateDeg as number;

    // Adverse yaw + weathercock damping in manual flight too
    const adverseSlipTarget = clamp(-bodyRollRateDeg * 0.032, -3.5, 3.5);
    const slipSpring = stepDampedSpring(
      state.sideslipDeg as number,
      state.sideslipVelDeg as number,
      adverseSlipTarget,
      2.9,
      0.74,
      dt,
    );
    state.sideslipDeg = clamp(slipSpring.value, -4.5, 4.5);
    state.sideslipVelDeg = clamp(slipSpring.velocity, -20, 20);

    if (Math.abs(bodyPitchRateDeg) > 1e-4) {
      q = quatMultiply(q, quatFromAxisAngle(1, 0, 0, bodyPitchRateDeg * RAD * dt));
    }
    if (Math.abs(bodyRollRateDeg) > 1e-4) {
      q = quatMultiply(q, quatFromAxisAngle(0, 0, 1, -bodyRollRateDeg * RAD * dt));
    }

    // Coordinated horizontal turn around world +Y from lateral wing lift (fades cleanly to 0 during pure vertical loops)
    basis = airlinerBasisFromQuat(q);
    const horizMask = 1 - smooth01(Math.abs(basis.forward.y), 0.55, 0.92);
    const latLift = clamp(-basis.right.y, -1, 1);
    const turnFactor = latLift * (1 + 0.52 * Math.abs(latLift)) * horizMask;
    const targetWorldYawRateDeg = clamp(((9.81 * turnFactor) / Math.max(48, state.speed)) / RAD * 1.45, -34, 34);
    state.yawRateDeg = (state.yawRateDeg as number) + (targetWorldYawRateDeg - (state.yawRateDeg as number)) * (1 - Math.exp(-6.2 * dt));
    const worldYawRateDeg = state.yawRateDeg as number;
    if (Math.abs(worldYawRateDeg) > 1e-4) {
      q = quatMultiply(quatFromAxisAngle(0, 1, 0, -worldYawRateDeg * RAD * dt), q);
    }

    // Gentle gravity nose-drop in a stall so stalls recover realistically without blocking normal-speed loops
    if (stallDeficit > 0) {
      const hAxisLen = Math.hypot(basis.forward.x, basis.forward.z);
      if (hAxisLen > 0.08) {
        // Horizontal axis perpendicular to nose heading so nose dips toward -Y
        const hx = -basis.forward.z / hAxisLen;
        const hz = basis.forward.x / hAxisLen;
        q = quatMultiply(quatFromAxisAngle(hx, 0, hz, -stallDeficit * 0.45 * RAD * dt), q);
      }
    }

    q = quatNormalize(q);
    basis = airlinerBasisFromQuat(q);
    state.quat = q;

    const synced = yawPitchBankFromBasis(basis, state.yawDeg, state.bankDeg);
    state.yawDeg = synced.yawDeg;
    state.pitchDeg = synced.pitchDeg;
    state.bankDeg = synced.bankDeg;

    // 3D flight velocity: separated aerodynamic lift lag when upright (weighty flare & turns),
    // blending seamlessly to direct nose axis during steep 360° loops/aerobatics!
    const uprightMask = smooth01(basis.up.y, 0.35, 0.85) * (1 - smooth01(Math.abs(basis.forward.y), 0.45, 0.85));
    const aoaRad = aoaTrimDeg * RAD * uprightMask;
    const eqDir = normalizeVec3(
      basis.forward.x - basis.up.x * Math.sin(aoaRad),
      basis.forward.y - basis.up.y * Math.sin(aoaRad),
      basis.forward.z - basis.up.z * Math.sin(aoaRad),
      basis.forward.x,
      basis.forward.y,
      basis.forward.z,
    );
    const eqPathPitchDeg = Math.asin(clamp(eqDir.y, -1, 1)) / RAD;
    const liftRespRate = 2.7 + speedRatio * 2.5 + state.flapsDeploy * 0.85 + (1 - uprightMask) * 9.0;
    state.flightPathPitchDeg =
      (state.flightPathPitchDeg as number) +
      (eqPathPitchDeg - (state.flightPathPitchDeg as number)) * (1 - Math.exp(-liftRespRate * dt));
    const trackErr = wrapAngle180(state.yawDeg - (state.flightPathYawDeg as number));
    const sideRate = 6.2 + speedRatio * 2.8 + (1 - uprightMask) * 10.0;
    state.flightPathYawDeg = wrapAngle360((state.flightPathYawDeg as number) + trackErr * (1 - Math.exp(-sideRate * dt)));

    if (uprightMask > 0.5) {
      const pYaw = (state.flightPathYawDeg as number) * RAD;
      const pPit = clamp(state.flightPathPitchDeg as number, -78, 78) * RAD;
      const inertX = Math.sin(pYaw) * Math.cos(pPit);
      const inertY = Math.sin(pPit);
      const inertZ = -Math.cos(pYaw) * Math.cos(pPit);
      const blendInert = smooth01(uprightMask, 0.5, 0.85);
      const blended = normalizeVec3(
        eqDir.x * (1 - blendInert) + inertX * blendInert,
        eqDir.y * (1 - blendInert) + inertY * blendInert,
        eqDir.z * (1 - blendInert) + inertZ * blendInert,
        eqDir.x,
        eqDir.y,
        eqDir.z,
      );
      flightDirX = blended.x;
      flightDirY = blended.y;
      flightDirZ = blended.z;
    } else {
      flightDirX = eqDir.x;
      flightDirY = eqDir.y;
      flightDirZ = eqDir.z;
    }
    baseG = basis.up.y;
    pitchRateRadForG = bodyPitchRateDeg * RAD;
    state.aoaDeg = clamp(
      uprightMask > 0.5
        ? state.pitchDeg - (state.flightPathPitchDeg as number)
        : aoaTrimDeg * uprightMask + bodyPitchRateDeg * 0.12,
      -14,
      24,
    );
  }

  // Smooth control surface animations (including subtle adverse-yaw rudder coordination)
  state.aileron += (effectiveSteerX - state.aileron) * (1 - Math.exp(-8 * dt));
  state.elevator += (effectiveSteerY - state.elevator) * (1 - Math.exp(-8 * dt));
  const rudderTarget = clamp(effectiveSteerX * 0.35 - (state.sideslipDeg as number) * 0.08, -1, 1);
  state.rudder += (rudderTarget - state.rudder) * (1 - Math.exp(-6.5 * dt));

  // Normal G-load (supports positive pull-up loop G and negative inverted G!), and 2nd-order aeroelastic wing flex with turbulence breathing
  const centripetalG = (state.speed * pitchRateRadForG) / 9.81;
  const targetG = clamp(baseG + centripetalG * (assist ? 0.78 : 0.48), -1.8, 3.8);
  state.gLoad = (state.gLoad as number) + (targetG - (state.gLoad as number)) * (1 - Math.exp(-9.5 * dt));
  const turbWingPulse = turbRollGust * 0.085;
  const targetFlexAir = clamp(
    (state.gLoad as number) * (0.94 + 0.08 * speedRatio) + state.flapsDeploy * 0.06 - state.spoilers * 0.14 + turbWingPulse,
    -0.55,
    2.35,
  );
  const wfAir = stepDampedSpring(state.wingFlex as number, state.wingFlexVel as number, targetFlexAir, 7.6, 0.36, dt);
  state.wingFlex = clamp(wfAir.value, -0.85, 2.35);
  state.wingFlexVel = wfAir.velocity;

  // Longitudinal thrust vs drag + gravity along path, with high-altitude TAS envelope (>1200 m AGL -> 250 m/s)
  // and optional high-altitude cruiseWarp (>1500 m AGL -> 650 m/s) for smooth cross-Honshu flights.
  const groundNow = guidance
    ? resolveRunwayGroundElevation(state.x, state.z, guidance.runway, groundHeight, options).elevationM
    : groundHeight(state.x, state.z);
  const aglNow = Math.max(0, state.y - groundNow);
  const highAltBlend = smooth01(aglNow, 1200, 6500);
  const baseMaxSpeed = AIRLINER_MAX_SPEED + (AIRLINER_HIGH_ALT_MAX_SPEED - AIRLINER_MAX_SPEED) * highAltBlend;
  const canWarp = cruiseWarp && state.flapsDeploy < 0.05 && state.gearDeploy < 0.05 && !braking;
  const warpBlend = canWarp ? smooth01(aglNow, 1500, 2200) : 0;
  const effectiveMaxSpeed = baseMaxSpeed + (AIRLINER_WARP_MAX_SPEED - baseMaxSpeed) * warpBlend;

  const airDensityFactor = 1 - 0.44 * highAltBlend;
  const warpSpeedRatio = AIRLINER_HIGH_ALT_MAX_SPEED / Math.max(AIRLINER_HIGH_ALT_MAX_SPEED, effectiveMaxSpeed);
  const dragCoeff =
    0.00052 *
    airDensityFactor *
    (1 - warpBlend + warpBlend * warpSpeedRatio * warpSpeedRatio * 1.45) *
    (1 + state.flapsDeploy * 0.48 + state.gearDeploy * 0.28 + state.spoilers * 0.85);
  const dragAccel = dragCoeff * state.speed * state.speed;
  // Calibrated so throttle ~0.44 with Flaps 30 + Gear Down holds ~72 m/s on a -3° glide slope,
  // throttle ~0.64 clean holds ~128 m/s low-altitude cruise, FL300+ reaches ~250 m/s, and warp reaches 650 m/s.
  const maxThrustAccel = 18.8 * (1 + warpBlend * 2.2);
  const thrustAccel = maxThrustAccel * state.engineN1;
  const gravityAlongPath = -9.81 * flightDirY;
  const longAccel = thrustAccel - dragAccel + gravityAlongPath;
  if (state.speed > effectiveMaxSpeed) {
    // Smoothly bleed overspeed when descending or turning off cruiseWarp (never snap velocity)
    state.speed = Math.max(effectiveMaxSpeed, state.speed + Math.min(longAccel, -48) * dt);
  } else {
    state.speed = clamp(state.speed + longAccel * dt, 38, effectiveMaxSpeed);
  }

  // Integrate 3D velocity & position using true latitude-corrected metric scaling
  const yawRad = state.yawDeg * RAD;
  let vy = state.speed * flightDirY - stallDeficit * 0.65;

  // Subtle ground effect cushion within 14 m over a runway during landing flare (never pushes vy upward)
  if (guidance && guidance.overRunway && guidance.wheelAglM > 0 && guidance.wheelAglM < 14 && vy < -0.7 && state.pitchDeg > 1.5) {
    const ge = 1 - smooth01(guidance.wheelAglM, 0, 14);
    vy = Math.min(-0.65, vy + ge * Math.min(1.1, -vy * 0.3));
  }

  const minX = bounds[0] + AIRLINER_BOUNDS_MARGIN;
  const maxX = bounds[2] - AIRLINER_BOUNDS_MARGIN;
  const minZ = bounds[1] + AIRLINER_BOUNDS_MARGIN;
  const maxZ = bounds[3] - AIRLINER_BOUNDS_MARGIN;

  // Gentle real crosswind advection in manual Assist OFF flight (rewards authentic crab-and-decrab on final!)
  const windDriftScale = !assist && !cruiseWarp ? smooth01(state.wheelAgl, 2, 18) * 0.26 : 0;
  state.x = clamp(state.x + ((flightDirX * state.speed + wind.windVxMps * windDriftScale) * dt) / localScale.sx, minX, maxX);
  state.z = clamp(state.z + ((flightDirZ * state.speed + wind.windVzMps * windDriftScale) * dt) / localScale.sy, minZ, maxZ);
  state.y = Math.min(AIRLINER_CEILING, state.y + vy * dt);

  // Check runway / airfield contact vs terrain/building safety floor
  const gAfterRaw = findBestRunwayGuidance(state, groundHeight, state.activeRunwayId, options);
  const gAfter = reconcileAnchoredDeck(state, gAfterRaw, dt).guidance;
  const onAirfield = inAirportClearing(state.x, state.z);
  if (!gAfter && !onAirfield) {
    state.anchoredDeckY = undefined;
    state.anchoredRunwayId = null;
  }
  const surfHere = surfaceHeight(state.x, state.z);
  const groundHere = gAfter
    ? resolveRunwayGroundElevation(state.x, state.z, gAfter.runway, groundHeight, options).elevationM
    : groundHeight(state.x, state.z);
  const isOverRunway = Boolean(gAfter && gAfter.overRunway);
  const runwayDeckY = gAfter ? gAfter.deckY : groundHere + 0.45;
  const closeFinal = Boolean(gAfter && gAfter.inApproachCone && gAfter.distToThresholdM < 1500);
  const refSurface = isOverRunway ? runwayDeckY : onAirfield || closeFinal ? groundHere + 0.45 : surfHere;
  const prevWheelAgl = state.wheelAgl;
  state.wheelAgl = Math.max(0, state.y - (refSurface + AIRLINER_GEAR_HEIGHT));
  if (isOverRunway || closeFinal || Boolean(gAfter && gAfter.inApproachCone) || onAirfield) {
    state.gpwsCalloutM = resolveGpwsCrossingM(prevWheelAgl, state.wheelAgl, vy);
  }

  // Gear warning when low on approach or over airfield with gear retracted
  state.gearWarning = Boolean(
    ((gAfter && gAfter.inApproachCone && gAfter.distToThresholdM < 2200) || onAirfield) &&
      state.wheelAgl < 150 &&
      !state.gearDown,
  );

  const canLandHere = isOverRunway || (onAirfield && (!gAfter || gAfter.alongM >= -70));
  const landDeckY = isOverRunway && gAfter ? gAfter.deckY : groundHere + 0.45;
  const landLabel = gAfter ? gAfter.runway.label : 'AIRFIELD';
  const landAcross = gAfter ? Math.abs(gAfter.acrossM) : 0;
  const landAlong = gAfter ? gAfter.alongM : 0;

  if (canLandHere && state.y <= landDeckY + AIRLINER_GEAR_HEIGHT + 0.35 && vy <= 1.2) {
    const sinkMps = Math.max(0, -vy);
    const gearReady = state.gearDeploy > 0.55 || (state.gearDown && state.gearDeploy > 0.4);
    const report = classifyTouchdown(sinkMps, landAcross, landAlong, landLabel, gearReady);
    state.touchdown = report;
    if (!gearReady) {
      // Go-around cushion ONLY when landing gear is retracted: never clip fuselage into runway
      state.y = landDeckY + AIRLINER_GEAR_HEIGHT + 4.5;
      state.pitchDeg = Math.max(state.pitchDeg, 8);
      state.flightPathPitchDeg = Math.max(state.flightPathPitchDeg ?? 0, 4.5);
      state.pitchRateDeg = Math.max(0, state.pitchRateDeg ?? 0);
      state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
      state.throttle = Math.max(state.throttle, 0.9);
      state.gearDown = true;
      vy = Math.max(3.5, Math.abs(vy) * 0.4);
    } else {
      // Touchdown! Always enter rollout cleanly when landing gear is down (never bounce player back into sky)
      state.y = landDeckY + AIRLINER_GEAR_HEIGHT + 0.14;
      state.phase = 'rollout';
      state.justTouchedDown = true;
      state.noseGearDown = false;
      if (gAfter) state.activeRunwayId = gAfter.runway.runwayId;
      state.throttle = 0;
      state.spoilers = 0.25;
      state.gearSquat = clamp(0.22 + sinkMps * 0.10, 0.22, 0.55);
      state.gearSquatVel = clamp(2.4 + sinkMps * 1.4, 2.2, 8.8);
      state.wingFlexVel = clamp(-3.2 - sinkMps * 1.45, -10.5, -2.6);
      state.gLoad = clamp(1.2 + sinkMps * 0.28, 1.2, 2.8);
      state.cameraShake = clamp(0.34 + sinkMps * 0.18, 0.34, 1.0);
      state.rolloutRumble = clamp(0.42 + smooth01(state.speed, 20, 72) * 0.26, 0, 1);
      state.bankDeg *= 0.25;
      state.pitchDeg = clamp(state.pitchDeg, -1, 6);
      state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
      state.runwayRemainingM = gAfter ? Math.max(0, gAfter.runway.length - gAfter.alongM) : 1200;
      vy = 0;
    }
  } else if (!canLandHere) {
    if (closeFinal) {
      // Inside final approach corridor right before threshold: never kick nose up into a bounce;
      // gently keep wheels clear of ground until reaching the runway deck.
      const corridorFloor = groundHere + AIRLINER_GEAR_HEIGHT + 1.2;
      if (state.y < corridorFloor) {
        state.y = corridorFloor;
        if (state.pitchDeg < -8) {
          state.pitchDeg = -8;
          state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
        }
        vy = Math.max(-0.5, vy);
      }
    } else {
      // 3D swept building collision (skyscrapers, towers, terminals) without rooftop height bouncing.
      if (collider) {
        const nextPos = { x: state.x, y: state.y, z: state.z };
        const colRes = collider.sweepSphere(
          { x: prevX, y: prevY, z: prevZ },
          nextPos,
          AIRLINER_COLLISION_RADIUS,
          { verticalRadius: AIRLINER_COLLISION_VERT_RADIUS },
        );
        if (colRes.hit) {
          state.x = clamp(nextPos.x, minX, maxX);
          state.z = clamp(nextPos.z, minZ, maxZ);
          state.y = Math.min(AIRLINER_CEILING, nextPos.y);
          if (colRes.hitSide) {
            const hLen = Math.hypot(colRes.nx, colRes.nz);
            if (hLen > 1e-4) {
              const wnx = colRes.nx / hLen;
              const wnz = colRes.nz / hLen;
              const fwdX = Math.sin(state.yawDeg * RAD);
              const fwdZ = -Math.cos(state.yawDeg * RAD);
              const inward = -(fwdX * wnx + fwdZ * wnz);
              if (inward > 0.02) {
                const t1x = -wnz, t1z = wnx;
                const dot1 = fwdX * t1x + fwdZ * t1z;
                const sideSign = Math.abs(dot1) > 0.14 ? Math.sign(dot1) : (state.bankDeg < 0 ? -1 : 1);
                const escapeX = t1x * sideSign * 0.92 + wnx * 0.39;
                const escapeZ = t1z * sideSign * 0.92 + wnz * 0.39;
                const targetYaw = wrapAngle360(Math.atan2(escapeX, -escapeZ) / RAD);
                const yawErr = wrapAngle180(targetYaw - state.yawDeg);
                state.yawDeg = wrapAngle360(state.yawDeg + yawErr * (1 - Math.exp(-(6 + 12 * inward) * dt)));
                state.flightPathYawDeg = state.yawDeg;
                state.speed = Math.max(AIRLINER_STALL_CLEAN + 2, state.speed * clamp(1 - inward * 0.16, 0.82, 0.98));
                state.pitchDeg = Math.max(state.pitchDeg, 4.5);
                state.flightPathPitchDeg = Math.max(state.flightPathPitchDeg ?? 0, 2.5);
                state.pitchRateDeg = Math.max(0, state.pitchRateDeg ?? 0);
                state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
                state.collisionBump = Math.max(state.collisionBump ?? 0, clamp(inward, 0.2, 1));
              }
            }
          }
          if (colRes.hitTop) {
            state.pitchDeg = Math.max(state.pitchDeg, 5.5);
            state.flightPathPitchDeg = Math.max(state.flightPathPitchDeg ?? 0, 3.0);
            state.pitchRateDeg = Math.max(0, state.pitchRateDeg ?? 0);
            state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
            vy = Math.max(0, vy);
            state.collisionBump = Math.max(state.collisionBump ?? 0, 0.25);
          }
        }
      }
      // Prevent clipping through terrain outside airports (use smooth ground when 3D collider handles buildings).
      const terrainFloorFn = collider ? groundHeight : surfaceHeight;
      const rawFloorNow = terrainFloorFn(state.x, state.z);
      const floorNow = gAfter ? Math.max(rawFloorNow, groundHere) : rawFloorNow;
      const look = Math.max(90, state.speed * 1.4);
      const aheadX = state.x + (Math.sin(yawRad) * look) / localScale.sx;
      const aheadZ = state.z - (Math.cos(yawRad) * look) / localScale.sy;
      const rawAheadSurf = terrainFloorFn(aheadX, aheadZ);
      const aheadSurf = gAfter
        ? Math.max(rawAheadSurf, resolveRunwayGroundElevation(aheadX, aheadZ, gAfter.runway, groundHeight, options).elevationM)
        : rawAheadSurf;
      const minAllowedY = Math.max(floorNow, aheadSurf - 18) + AIRLINER_MIN_CLEARANCE;
      if (state.y < minAllowedY + 28) {
        const cushion = 1 - smooth01(state.y - minAllowedY, 0, 28);
        if (state.pitchDeg < cushion * 12) {
          state.pitchDeg = Math.max(state.pitchDeg, cushion * 12);
          state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
        }
      }
      const hardFloor = floorNow + AIRLINER_MIN_CLEARANCE;
      if (state.y < hardFloor) {
        state.y = hardFloor;
        if (state.pitchDeg < 4 || (isValidQuat(state.quat) && airlinerBasisFromQuat(state.quat).up.y < 0)) {
          state.pitchDeg = Math.max(4, state.pitchDeg);
          state.bankDeg = clamp(state.bankDeg, -25, 25);
          state.flightPathPitchDeg = Math.max(state.flightPathPitchDeg ?? 0, 2.5);
          state.pitchRateDeg = Math.max(0, state.pitchRateDeg ?? 0);
          state.quat = quatFromYawPitchBank(state.yawDeg, state.pitchDeg, state.bankDeg);
        }
        vy = Math.max(0, vy);
      }
    }
  }

  state.machNumber = state.speed / isaSpeedOfSoundMps(state.y);
  if (!state.justTouchedDown) {
    const stallBuffet = smooth01(stallSpeed * 1.15 - state.speed, 0, stallSpeed * 0.18) * 0.58;
    const spoilerBuffet = state.spoilers * smooth01(state.speed, 65, 165) * 0.16;
    const colShake = (state.collisionBump ?? 0) * 0.92;
    const prevAirShake = (state.cameraShake as number) * Math.exp(-5.0 * dt);
    state.cameraShake = clamp(Math.max(prevAirShake, stallBuffet, spoilerBuffet, colShake), 0, 1);
  }

  state.vx = (state.x - prevX) / dt;
  state.vy = state.justTouchedDown ? 0 : (state.y - prevY) / dt;
  state.vz = (state.z - prevZ) / dt;
  state.verticalSpeedMps = state.vy;

  return { state, guidance: gAfter };
}

/** Adjust free 360° orbit offset around the airliner (360° in `chase`, window look in `wing`, head-look in `cockpit`). */
export function orbitAirlinerChaseCamera(
  cam: AirlinerChaseCameraState,
  dYawDeg: number,
  dPitchDeg: number,
  cameraMode: AirlinerCameraMode = 'chase',
): void {
  if (!Number.isFinite(dYawDeg) || !Number.isFinite(dPitchDeg)) return;
  if (cameraMode !== 'chase' && cameraMode !== 'wing' && cameraMode !== 'cockpit') return;
  cam.orbitReturning = false;
  if (cameraMode === 'wing') {
    cam.orbitYawDeg = clamp((cam.orbitYawDeg ?? 0) + dYawDeg, -36, 36);
    cam.orbitPitchDeg = clamp((cam.orbitPitchDeg ?? 0) + dPitchDeg, -22, 22);
    return;
  }
  if (cameraMode === 'cockpit') {
    cam.orbitYawDeg = clamp((cam.orbitYawDeg ?? 0) + dYawDeg, -22, 22);
    cam.orbitPitchDeg = clamp((cam.orbitPitchDeg ?? 0) + dPitchDeg, -10, 14);
    return;
  }
  cam.orbitYawDeg = wrapAngle180((cam.orbitYawDeg ?? 0) + dYawDeg);
  cam.orbitPitchDeg = clamp((cam.orbitPitchDeg ?? 0) + dPitchDeg, -38, 68);
}

/** Zoom the chase camera smoothly in/out around the 787 (`scaleFactor < 1` zooms closer, `> 1` pulls out). */
export function zoomAirlinerChaseCamera(
  cam: AirlinerChaseCameraState,
  scaleFactor: number,
): void {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return;
  cam.orbitReturning = false;
  const cur = Number.isFinite(cam.orbitDistScale) ? (cam.orbitDistScale as number) : 1;
  cam.orbitDistScale = clamp(cur * scaleFactor, 0.55, 2.5);
}

/** Smoothly spring free orbit angles & zoom back behind the 787 tail (triggered by `Home` or double-click). */
export function resetAirlinerChaseOrbit(cam: AirlinerChaseCameraState): void {
  cam.orbitReturning = true;
}

/**
 * Pure spatial acoustic observer geometry between the active camera and the Boeing 787-8:
 * - `observerDistM`: true WGS84 metric distance (m)
 * - `radialVelMps`: rate of change of distance (`< 0` approaching -> Doppler pitch up, `> 0` receding -> Doppler down)
 * - `exhaustCone`: alignment `[0, 1]` of the observer behind the GEnx-1B rear exhaust jet shear cone
 */
export function computeAirlinerAudioObserver(
  plane: Pick<AirlinerFlightState, 'x' | 'y' | 'z' | 'vx' | 'vy' | 'vz' | 'yawDeg' | 'pitchDeg' | 'bankDeg' | 'quat'>,
  cam: Pick<AirlinerChaseCameraState, 'x' | 'y' | 'z' | 'vx' | 'vy' | 'vz'>,
): { observerDistM: number; radialVelMps: number; exhaustCone: number } {
  const { sx, sy } = metricScaleAtZ(plane.z);
  const dx = (plane.x - cam.x) * sx;
  const dy = plane.y - cam.y;
  const dz = (plane.z - cam.z) * sy;
  const dist = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(dist) || dist < 1e-3) {
    return { observerDistM: 0, radialVelMps: 0, exhaustCone: 0.45 };
  }
  const invD = 1 / dist;
  const rvx = (plane.vx - cam.vx) * sx;
  const rvy = plane.vy - cam.vy;
  const rvz = (plane.vz - cam.vz) * sy;
  const radialVelMps = clamp((dx * rvx + dy * rvy + dz * rvz) * invD, -260, 260);

  const q = isValidQuat(plane.quat)
    ? quatNormalize(plane.quat)
    : quatFromYawPitchBank(plane.yawDeg, plane.pitchDeg, plane.bankDeg);
  const fwd = airlinerBasisFromQuat(q).forward;
  // Vector from aircraft toward observer: -(dx, dy, dz) / dist; aft exhaust axis = -fwd.
  // Alignment behind exhaust = dot((-d/dist), -fwd) = dot(d/dist, fwd)
  const aftDot = clamp((dx * fwd.x + dy * fwd.y + dz * fwd.z) * invD, -1, 1);
  // Real high-bypass turbofan exhaust roar peaks in a broad ~35°–55° rear cone and stays strong directly behind
  const exhaustCone = clamp(smooth01(aftDot, -0.15, 0.88), 0, 1);
  return { observerDistM: dist, radialVelMps, exhaustCone };
}

/** Compute ideal camera target for `chase`, `cockpit`, or `wing` (over-wing passenger window). */
export function computeAirlinerCameraTarget(
  plane: AirlinerFlightState,
  surfaceHeight: (x: number, z: number) => number,
  camYawDeg = plane.yawDeg,
  camPitchDeg = plane.pitchDeg * 0.35,
  chaseDist = AIRLINER_CHASE_DIST,
  orbitYawDeg = 0,
  orbitPitchDeg = 0,
  orbitDistScale = 1,
): {
  posX: number;
  posY: number;
  posZ: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  rollDeg: number;
} {
  const { sx, sy } = metricScaleAtZ(plane.z);
  const planeQ = isValidQuat(plane.quat)
    ? quatNormalize(plane.quat)
    : quatFromYawPitchBank(plane.yawDeg, plane.pitchDeg, plane.bankDeg);
  const pBasis = airlinerBasisFromQuat(planeQ);
  if (plane.cameraMode === 'cockpit') {
    // Cockpit windshield eye sits ~24.2 m forward of center, ~2.35 m above fuselage centerline (full 3D quaternion basis)
    const posX = plane.x + (pBasis.forward.x * 24.2 + pBasis.up.x * 2.35) / sx;
    const posY = plane.y + pBasis.forward.y * 24.2 + pBasis.up.y * 2.35;
    const posZ = plane.z + (pBasis.forward.z * 24.2 + pBasis.up.z * 2.35) / sy;
    // Pitch boresight slightly downward (-2.6° around aircraft right axis) so runway & PAPI sit cleanly below glareshield
    const cosD = Math.cos(-2.6 * RAD);
    const sinD = Math.sin(-2.6 * RAD);
    let lookFwd = {
      x: pBasis.forward.x * cosD + pBasis.up.x * sinD,
      y: pBasis.forward.y * cosD + pBasis.up.y * sinD,
      z: pBasis.forward.z * cosD + pBasis.up.z * sinD,
    };
    const headYaw = clamp(orbitYawDeg, -22, 22) * RAD;
    const headPitch = clamp(orbitPitchDeg, -10, 14) * RAD;
    if (Math.abs(headYaw) > 1e-4) {
      lookFwd = rotateAroundUnitAxis(lookFwd, pBasis.up, -headYaw);
    }
    if (Math.abs(headPitch) > 1e-4) {
      const pitchAxis = normalizeVec3(
        lookFwd.y * pBasis.up.z - lookFwd.z * pBasis.up.y,
        lookFwd.z * pBasis.up.x - lookFwd.x * pBasis.up.z,
        lookFwd.x * pBasis.up.y - lookFwd.y * pBasis.up.x,
        pBasis.right.x,
        pBasis.right.y,
        pBasis.right.z,
      );
      lookFwd = rotateAroundUnitAxis(lookFwd, pitchAxis, headPitch);
    }
    return {
      posX,
      posY,
      posZ,
      lookX: posX + (lookFwd.x * 350) / sx,
      lookY: posY + lookFwd.y * 350,
      lookZ: posZ + (lookFwd.z * 350) / sy,
      rollDeg: plane.assistEnabled ? plane.bankDeg * 0.45 : plane.bankDeg,
    };
  }

  if (plane.cameraMode === 'wing') {
    // Row 12K starboard over-wing cabin window (outside fuselage skin r=2.90m, framing GEnx-1B engine,
    // flexing composite wing, Fowler flaps, spoilers, and Dreamliner raked wingtip against the landscape!)
    const posX = plane.x + (pBasis.right.x * 3.55 + pBasis.up.x * 1.05 + pBasis.forward.x * 11.5) / sx;
    const posY = plane.y + (pBasis.right.y * 3.55 + pBasis.up.y * 1.05 + pBasis.forward.y * 11.5);
    const posZ = plane.z + (pBasis.right.z * 3.55 + pBasis.up.z * 1.05 + pBasis.forward.z * 11.5) / sy;
    let lookDir = normalizeVec3(
      pBasis.right.x * 24.5 + pBasis.up.x * 0.35 - pBasis.forward.x * 20.5,
      pBasis.right.y * 24.5 + pBasis.up.y * 0.35 - pBasis.forward.y * 20.5,
      pBasis.right.z * 24.5 + pBasis.up.z * 0.35 - pBasis.forward.z * 20.5,
      pBasis.right.x,
      pBasis.right.y,
      pBasis.right.z,
    );
    const lookYaw = clamp(orbitYawDeg, -36, 36) * RAD;
    const lookPitch = clamp(orbitPitchDeg, -22, 22) * RAD;
    if (Math.abs(lookYaw) > 1e-4) {
      lookDir = rotateAroundUnitAxis(lookDir, pBasis.up, -lookYaw);
    }
    if (Math.abs(lookPitch) > 1e-4) {
      const pitchAxis = normalizeVec3(
        lookDir.y * pBasis.up.z - lookDir.z * pBasis.up.y,
        lookDir.z * pBasis.up.x - lookDir.x * pBasis.up.z,
        lookDir.x * pBasis.up.y - lookDir.y * pBasis.up.x,
        pBasis.forward.x,
        pBasis.forward.y,
        pBasis.forward.z,
      );
      lookDir = rotateAroundUnitAxis(lookDir, pitchAxis, lookPitch);
    }
    return {
      posX,
      posY,
      posZ,
      lookX: posX + (lookDir.x * 320) / sx,
      lookY: posY + lookDir.y * 320,
      lookZ: posZ + (lookDir.z * 320) / sy,
      rollDeg: 0,
    };
  }

  const effDist = chaseDist * clamp(orbitDistScale, 0.55, 2.5);
  const fwd = viewForward(camYawDeg, camPitchDeg);
  // Raise chase camera slightly during approach/rollout so the tailfin never blocks the runway ahead
  const approachLift =
    plane.phase === 'rollout' || plane.phase === 'stopped' || plane.phase === 'takeoff'
      ? 3.8
      : plane.gearDeploy * 3.0;
  const basePosX = plane.x - (fwd.x * effDist) / sx;
  const basePosZ = plane.z - (fwd.z * effDist) / sy;
  const basePosY = Math.max(surfaceHeight(basePosX, basePosZ) + 6, plane.y - fwd.y * effDist + AIRLINER_CHASE_HEIGHT + approachLift);
  const lookYaw = wrapAngle360(camYawDeg + wrapAngle180(plane.yawDeg - camYawDeg) * 0.72);
  const lookPitch = clamp(camPitchDeg + (plane.pitchDeg - camPitchDeg) * 0.45 - 1.2, -22, 10);
  const lookFwd = viewForward(lookYaw, lookPitch);
  const baseLookX = plane.x + (lookFwd.x * AIRLINER_CHASE_LOOK_AHEAD) / sx;
  const baseLookY = plane.y + lookFwd.y * AIRLINER_CHASE_LOOK_AHEAD + 1.5;
  const baseLookZ = plane.z + (lookFwd.z * AIRLINER_CHASE_LOOK_AHEAD) / sy;
  const baseRoll = Math.sin(plane.bankDeg * RAD) * (plane.assistEnabled ? 5.5 : 15);

  const orbitMag = Math.hypot(orbitYawDeg, orbitPitchDeg);
  if (orbitMag > 0.05) {
    // Smoothly blend between tail-chase framing and centered 360° spherical orbit so starting/ending orbit never snaps
    const obBlend = smooth01(orbitMag, 0, 12);
    const azRad = wrapAngle360(camYawDeg + orbitYawDeg) * RAD;
    const elRad = clamp(11 + orbitPitchDeg, -32, 72) * RAD;
    const cosEl = Math.cos(elRad);
    const offX = -Math.sin(azRad) * cosEl * effDist;
    const offZ = Math.cos(azRad) * cosEl * effDist;
    const offY = Math.sin(elRad) * effDist;
    const orbX = plane.x + offX / sx;
    const orbZ = plane.z + offZ / sy;
    const orbY = Math.max(surfaceHeight(orbX, orbZ) + 5.5, plane.y + 1.4 + offY);
    const posX = basePosX + (orbX - basePosX) * obBlend;
    const posZ = basePosZ + (orbZ - basePosZ) * obBlend;
    const posY = Math.max(surfaceHeight(posX, posZ) + 5.5, basePosY + (orbY - basePosY) * obBlend);
    return {
      posX,
      posY,
      posZ,
      lookX: baseLookX + (plane.x - baseLookX) * obBlend,
      lookY: baseLookY + (plane.y + 1.2 - baseLookY) * obBlend,
      lookZ: baseLookZ + (plane.z - baseLookZ) * obBlend,
      rollDeg: baseRoll * (1 - obBlend),
    };
  }

  return {
    posX: basePosX,
    posY: basePosY,
    posZ: basePosZ,
    lookX: baseLookX,
    lookY: baseLookY,
    lookZ: baseLookZ,
    // Smooth sin(bank) horizon tilt in chase view: zero discontinuity when airliner rolls 360° past ±180°!
    rollDeg: baseRoll,
  };
}

/** Initialize smooth critically damped chase camera for the airliner from current camera pose. */
export function createAirlinerChaseCamera(
  camPos: { x: number; y: number; z: number },
  camLookDir: { x: number; y: number; z: number },
  initialVel: { vx: number; vy: number; vz: number } = { vx: 0, vy: 0, vz: 0 },
  plane?: AirlinerFlightState,
  surfaceHeight: (x: number, z: number) => number = () => 0,
  snapToIdeal = false,
): AirlinerChaseCameraState {
  const initYaw = plane ? plane.yawDeg : wrapAngle360(Math.atan2(camLookDir.x, -camLookDir.z) / RAD);
  const initPitch = plane ? plane.pitchDeg * 0.35 : 0;
  const ideal = plane
    ? computeAirlinerCameraTarget(plane, surfaceHeight, initYaw, initPitch, AIRLINER_CHASE_DIST)
    : {
        posX: camPos.x,
        posY: camPos.y,
        posZ: camPos.z,
        lookX: camPos.x + camLookDir.x * 120,
        lookY: camPos.y + camLookDir.y * 120,
        lookZ: camPos.z + camLookDir.z * 120,
      };

  if (snapToIdeal) {
    return {
      x: ideal.posX,
      y: ideal.posY,
      z: ideal.posZ,
      vx: plane?.vx ?? 0,
      vy: plane?.vy ?? 0,
      vz: plane?.vz ?? 0,
      lookX: ideal.lookX,
      lookY: ideal.lookY,
      lookZ: ideal.lookZ,
      camYawDeg: initYaw,
      camYawVel: 0,
      camPitchDeg: initPitch,
      camPitchVel: 0,
      chaseDist: AIRLINER_CHASE_DIST,
      chaseDistVel: 0,
      entryOx: 0,
      entryOy: 0,
      entryOz: 0,
      entryVx: 0,
      entryVy: 0,
      entryVz: 0,
      entryLookOx: 0,
      entryLookOy: 0,
      entryLookOz: 0,
      entryLookVx: 0,
      entryLookVy: 0,
      entryLookVz: 0,
      fovOffset: 0,
      fovVel: 0,
      rollDeg: 0,
      rollVel: 0,
    };
  }

  const len = Math.hypot(camLookDir.x, camLookDir.y, camLookDir.z) || 1;
  const dx = camLookDir.x / len;
  const dy = camLookDir.y / len;
  const dz = camLookDir.z / len;
  const lookDist = AIRLINER_CHASE_DIST + AIRLINER_CHASE_LOOK_AHEAD;
  const initLookX = camPos.x + dx * lookDist;
  const initLookY = camPos.y + dy * lookDist;
  const initLookZ = camPos.z + dz * lookDist;
  const pvx = plane?.vx ?? 0;
  const pvy = plane?.vy ?? 0;
  const pvz = plane?.vz ?? 0;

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
    chaseDist: AIRLINER_CHASE_DIST,
    chaseDistVel: 0,
    entryOx: camPos.x - ideal.posX,
    entryOy: camPos.y - ideal.posY,
    entryOz: camPos.z - ideal.posZ,
    entryVx: initialVel.vx - pvx,
    entryVy: initialVel.vy - pvy,
    entryVz: initialVel.vz - pvz,
    entryLookOx: initLookX - ideal.lookX,
    entryLookOy: initLookY - ideal.lookY,
    entryLookOz: initLookZ - ideal.lookZ,
    entryLookVx: initialVel.vx - pvx,
    entryLookVy: initialVel.vy - pvy,
    entryLookVz: initialVel.vz - pvz,
    fovOffset: 0,
    fovVel: 0,
    rollDeg: 0,
    rollVel: 0,
  };
}

/** Step critically damped chase / cockpit / wing / flyby / spotter camera for the airliner. */
export function stepAirlinerChaseCamera(
  cam: AirlinerChaseCameraState,
  plane: AirlinerFlightState,
  dtSec: number,
  surfaceHeight: (x: number, z: number) => number,
  reducedMotion: boolean,
  terrainHeight?: (x: number, z: number) => number,
  collider?: BuildingColliderQuery,
  guidance?: ApproachGuidance | null,
): AirlinerChaseCameraState {
  const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
  if (dt <= 0) return cam;
  if (!Number.isFinite(cam.armScale)) cam.armScale = 1;
  if (!Number.isFinite(cam.shakePhase)) cam.shakePhase = 0;
  if (!Number.isFinite(cam.shakeImpulse)) cam.shakeImpulse = 0;
  if (!Number.isFinite(cam.orbitYawDeg)) cam.orbitYawDeg = 0;
  if (!Number.isFinite(cam.orbitPitchDeg)) cam.orbitPitchDeg = 0;
  if (!Number.isFinite(cam.orbitDistScale)) cam.orbitDistScale = 1;
  if (!Number.isFinite(cam.spotterFovOffset)) cam.spotterFovOffset = 0;

  if (cam.orbitReturning) {
    const retAlpha = 1 - Math.exp(-6.5 * dt);
    cam.orbitYawDeg = wrapAngle180((cam.orbitYawDeg as number) * (1 - retAlpha));
    cam.orbitPitchDeg = (cam.orbitPitchDeg as number) * (1 - retAlpha);
    cam.orbitDistScale = (cam.orbitDistScale as number) + (1 - (cam.orbitDistScale as number)) * retAlpha;
    if (
      Math.abs(cam.orbitYawDeg) < 0.08 &&
      Math.abs(cam.orbitPitchDeg) < 0.08 &&
      Math.abs((cam.orbitDistScale as number) - 1) < 0.003
    ) {
      cam.orbitYawDeg = 0;
      cam.orbitPitchDeg = 0;
      cam.orbitDistScale = 1;
      cam.orbitReturning = false;
    }
  }

  if (reducedMotion) {
    cam.shakeImpulse = 0;
  } else {
    cam.shakePhase = ((cam.shakePhase as number) + dt) % 1000;
    if (plane.justTouchedDown) {
      const tdSink = plane.touchdown?.sinkMps ?? 1.5;
      cam.shakeImpulse = Math.max(cam.shakeImpulse as number, clamp(0.32 + tdSink * 0.16, 0.32, 1.0));
    }
    if (plane.justNoseTouchedDown) {
      cam.shakeImpulse = Math.max(cam.shakeImpulse as number, 0.22);
    }
    if ((plane.collisionBump ?? 0) > 0.05) {
      cam.shakeImpulse = Math.max(cam.shakeImpulse as number, clamp((plane.collisionBump ?? 0) * 0.9, 0.15, 0.95));
    }
    cam.shakeImpulse = (cam.shakeImpulse as number) * Math.exp(-5.2 * dt);
    if ((cam.shakeImpulse as number) < 0.002) cam.shakeImpulse = 0;
  }
  const shakeMag = reducedMotion
    ? 0
    : clamp(Math.max(plane.cameraShake ?? 0, cam.shakeImpulse ?? 0), 0, 1);

  const prevX = cam.x;
  const prevY = cam.y;
  const prevZ = cam.z;

  const bankRad = plane.bankDeg * RAD;
  const yawRate = clamp(((9.81 * Math.tan(bankRad)) / Math.max(48, plane.speed)) / RAD * 1.45, -24, 24);
  const yawDiff = wrapAngle180(cam.camYawDeg - plane.yawDeg);
  const syaw = stepCriticallyDampedSpring(yawDiff, cam.camYawVel, 0, -yawRate * 0.35, 5.2, dt);
  cam.camYawDeg = wrapAngle360(plane.yawDeg + syaw.value);
  cam.camYawVel = syaw.velocity;

  const targetPitch = plane.pitchDeg * (plane.pitchDeg > 0 ? 0.28 : 0.55);
  const spitch = stepCriticallyDampedSpring(cam.camPitchDeg, cam.camPitchVel, targetPitch, 0, 4.8, dt);
  cam.camPitchDeg = clamp(spitch.value, -25, 25);
  cam.camPitchVel = spitch.velocity;

  const speedPullback = smooth01(plane.speed, 90, AIRLINER_MAX_SPEED) * 8;
  const gPullback = clamp(((plane.gLoad ?? 1) - 1) * 3.8, -3.5, 7.5);
  const targetDist = AIRLINER_CHASE_DIST + (reducedMotion ? 0 : speedPullback + gPullback);
  const sdist = stepCriticallyDampedSpring(cam.chaseDist, cam.chaseDistVel, targetDist, 0, 4.5, dt);
  cam.chaseDist = clamp(sdist.value, 54, 88);
  cam.chaseDistVel = sdist.velocity;

  const entryOmega = 4.6;
  const ex = stepCriticallyDampedSpring(cam.entryOx, cam.entryVx, 0, 0, entryOmega, dt);
  const ey = stepCriticallyDampedSpring(cam.entryOy, cam.entryVy, 0, 0, entryOmega, dt);
  const ez = stepCriticallyDampedSpring(cam.entryOz, cam.entryVz, 0, 0, entryOmega, dt);
  cam.entryOx = ex.value; cam.entryVx = ex.velocity;
  cam.entryOy = ey.value; cam.entryVy = ey.velocity;
  cam.entryOz = ez.value; cam.entryVz = ez.velocity;

  const elx = stepCriticallyDampedSpring(cam.entryLookOx, cam.entryLookVx, 0, 0, entryOmega, dt);
  const ely = stepCriticallyDampedSpring(cam.entryLookOy, cam.entryLookVy, 0, 0, entryOmega, dt);
  const elz = stepCriticallyDampedSpring(cam.entryLookOz, cam.entryLookVz, 0, 0, entryOmega, dt);
  cam.entryLookOx = elx.value; cam.entryLookVx = elx.velocity;
  cam.entryLookOy = ely.value; cam.entryLookVy = ely.velocity;
  cam.entryLookOz = elz.value; cam.entryLookVz = elz.velocity;

  const cameraModeChanged = cam.fixedCamMode !== undefined && cam.fixedCamMode !== plane.cameraMode;
  if (cameraModeChanged) {
    cam.orbitYawDeg = 0;
    cam.orbitPitchDeg = 0;
    cam.orbitDistScale = 1;
    cam.orbitReturning = false;
  }
  const floorFn = collider && terrainHeight ? terrainHeight : surfaceHeight;
  const planeQ = isValidQuat(plane.quat)
    ? quatNormalize(plane.quat)
    : quatFromYawPitchBank(plane.yawDeg, plane.pitchDeg, plane.bankDeg);
  const pBasis = airlinerBasisFromQuat(planeQ);
  const freeOrbiting =
    Math.abs(cam.orbitYawDeg ?? 0) > 0.05 || Math.abs(cam.orbitPitchDeg ?? 0) > 0.05;
  const useFree3DCam = !plane.assistEnabled && plane.phase === 'flying' && !freeOrbiting;

  let target: {
    posX: number;
    posY: number;
    posZ: number;
    lookX: number;
    lookY: number;
    lookZ: number;
    rollDeg: number;
  };
  let externalTeleFov = 0;
  const isExternalFixedCam = plane.cameraMode === 'flyby' || plane.cameraMode === 'spotter';
  const safeExternalFloor = (fx: number, fz: number) => Math.max(floorFn(fx, fz), surfaceHeight(fx, fz));
  const resolveExternalAnchor = (fx: number, fy: number, fz: number) => {
    const p = { x: fx, y: Math.max(safeExternalFloor(fx, fz) + 5.5, fy), z: fz };
    if (collider) {
      collider.resolveSphere(p, 2.4, { verticalRadius: 2.0 });
      p.y = Math.max(safeExternalFloor(p.x, p.z) + 5.5, p.y);
    }
    return p;
  };

  if (isExternalFixedCam) {
    const { sx, sy } = metricScaleAtZ(plane.z);
    const modeChanged = cam.fixedCamMode !== plane.cameraMode;
    const hasFixed =
      Number.isFinite(cam.fixedCamX) && Number.isFinite(cam.fixedCamY) && Number.isFinite(cam.fixedCamZ);
    const yawRad = plane.yawDeg * RAD;
    const fwdX = Math.sin(yawRad);
    const fwdZ = -Math.cos(yawRad);
    const rightX = Math.cos(yawRad);
    const rightZ = Math.sin(yawRad);

    if (plane.cameraMode === 'spotter') {
      // Runway / Senrigawa Embankment Spotter camera once aircraft is within clear visual range of the runway
      // (< 1.4 km before threshold through rollout/takeoff); while farther out on long final (> 1.4 km),
      // use an unobstructed elevated air-to-air telephoto spotting perch so urban buildings never block the jet.
      const rwy = guidance?.runway ?? (plane.activeRunwayId ? getRunwayFrame(plane.activeRunwayId) : null);
      let nearRunwayVisual = false;
      let alongM = -9999;
      if (rwy) {
        const dxR = (plane.x - rwy.startX) * rwy.sx;
        const dzR = (plane.z - rwy.startZ) * rwy.sy;
        alongM = dxR * rwy.ux + dzR * rwy.uz;
        const acrossAbs = Math.abs(dxR * rwy.rx + dzR * rwy.rz);
        nearRunwayVisual = alongM >= -1400 && alongM <= rwy.length + 1200 && acrossAbs < 1600;
      }
      if (nearRunwayVisual && rwy) {
        const needsReanchor =
          modeChanged ||
          !hasFixed ||
          cam.fixedCamRunwayId !== rwy.runwayId ||
          Math.hypot(((cam.fixedCamX as number) - plane.x) * sx, ((cam.fixedCamZ as number) - plane.z) * sy) > 2200;
        if (needsReanchor) {
          // Cleared approach-corridor embankment angle (~75 m before threshold, 42 m starboard, +11 m above deck)
          // or mid-runway sideline panning perch during rollout / takeoff (unobstructed by neighboring buildings)
          const spotAlong = alongM > 900 ? clamp(alongM + 260, 260, Math.max(260, rwy.length - 220)) : -75;
          const spotAcross = alongM > 900 ? 64 : 42;
          const fx = rwy.startX + (rwy.ux * spotAlong + rwy.rx * spotAcross) / rwy.sx;
          const fz = rwy.startZ + (rwy.uz * spotAlong + rwy.rz * spotAcross) / rwy.sy;
          const deckRef = guidance ? guidance.deckY : rwy.elevationM + rwy.deckOffset;
          const anchored = resolveExternalAnchor(fx, deckRef + (alongM > 900 ? 11.5 : 11.0), fz);
          cam.fixedCamX = anchored.x;
          cam.fixedCamY = anchored.y;
          cam.fixedCamZ = anchored.z;
          cam.fixedCamRunwayId = rwy.runwayId;
        }
      } else {
        const distNow = hasFixed
          ? Math.hypot(
              ((cam.fixedCamX as number) - plane.x) * sx,
              (cam.fixedCamY as number) - plane.y,
              ((cam.fixedCamZ as number) - plane.z) * sy,
            )
          : Infinity;
        const pastDot = hasFixed
          ? ((plane.x - (cam.fixedCamX as number)) * sx * fwdX + (plane.z - (cam.fixedCamZ as number)) * sy * fwdZ)
          : Infinity;
        if (modeChanged || !hasFixed || cam.fixedCamRunwayId !== null || distNow > 460 || pastDot > 240) {
          const side = cam.flybySideSign === -1 ? -1 : 1;
          cam.flybySideSign = -side;
          const aheadM = clamp(plane.speed * 1.9, 125, 220);
          const sideM = 62 * side;
          const fx = plane.x + (fwdX * aheadM + rightX * sideM) / sx;
          const fz = plane.z + (fwdZ * aheadM + rightZ * sideM) / sy;
          const anchored = resolveExternalAnchor(fx, Math.max(safeExternalFloor(fx, fz) + 18, plane.y - 6), fz);
          cam.fixedCamX = anchored.x;
          cam.fixedCamY = anchored.y;
          cam.fixedCamZ = anchored.z;
          cam.fixedCamRunwayId = null;
        }
      }
    } else {
      // Cinematic Flyby camera: anchors ahead & abeam of trajectory, smoothly pans past, then leaps ahead on alternating side
      const distNow = hasFixed
        ? Math.hypot(
            ((cam.fixedCamX as number) - plane.x) * sx,
            (cam.fixedCamY as number) - plane.y,
            ((cam.fixedCamZ as number) - plane.z) * sy,
          )
        : Infinity;
      const pastDot = hasFixed
        ? ((plane.x - (cam.fixedCamX as number)) * sx * fwdX + (plane.z - (cam.fixedCamZ as number)) * sy * fwdZ)
        : Infinity;
      const passLimit = clamp(plane.speed * 2.3, 165, 310);
      if (modeChanged || !hasFixed || distNow > 650 || pastDot > passLimit) {
        const side = cam.flybySideSign === -1 ? -1 : 1;
        cam.flybySideSign = -side;
        const aheadM = clamp(plane.speed * 2.15, 130, 250);
        const sideM = clamp(42 + plane.speed * 0.08, 42, 62) * side;
        const fx = plane.x + (fwdX * aheadM + rightX * sideM) / sx;
        const fz = plane.z + (fwdZ * aheadM + rightZ * sideM) / sy;
        const predY = plane.y + clamp(plane.vy * 1.4, -32, 32) + 10;
        const anchored = resolveExternalAnchor(fx, Math.max(safeExternalFloor(fx, fz) + 14, predY), fz);
        cam.fixedCamX = anchored.x;
        cam.fixedCamY = anchored.y;
        cam.fixedCamZ = anchored.z;
        cam.fixedCamRunwayId = null;
      }
    }
    cam.fixedCamMode = plane.cameraMode;
    cam.entryOx = 0; cam.entryOy = 0; cam.entryOz = 0;
    cam.entryLookOx = 0; cam.entryLookOy = 0; cam.entryLookOz = 0;

    const obsDist = Math.hypot(
      (plane.x - (cam.fixedCamX as number)) * sx,
      plane.y - (cam.fixedCamY as number),
      (plane.z - (cam.fixedCamZ as number)) * sy,
    );
    const maxTele = plane.cameraMode === 'spotter' ? -15 : -10.5;
    const rawTeleFov = smooth01(obsDist, 95, 520) * maxTele;
    cam.spotterFovOffset = (cam.spotterFovOffset as number) + (rawTeleFov - (cam.spotterFovOffset as number)) * (1 - Math.exp(-4.5 * dt));
    externalTeleFov = cam.spotterFovOffset as number;

    const lx = plane.x - (cam.fixedCamX as number);
    const ly = plane.y + 1.0 - (cam.fixedCamY as number);
    const lz = plane.z - (cam.fixedCamZ as number);
    const lDir = normalizeVec3(lx * sx, ly, lz * sy, fwdX, 0, fwdZ);
    cam.camFwdX = lDir.x;
    cam.camFwdY = lDir.y;
    cam.camFwdZ = lDir.z;
    cam.upX = undefined;
    cam.upY = undefined;
    cam.upZ = undefined;

    target = {
      posX: cam.fixedCamX as number,
      posY: cam.fixedCamY as number,
      posZ: cam.fixedCamZ as number,
      lookX: plane.x,
      lookY: plane.y + 1.0,
      lookZ: plane.z,
      rollDeg: 0,
    };
  } else if (plane.cameraMode === 'wing') {
    cam.fixedCamMode = 'wing';
    cam.entryOx = 0; cam.entryOy = 0; cam.entryOz = 0;
    cam.entryLookOx = 0; cam.entryLookOy = 0; cam.entryLookOz = 0;
    target = computeAirlinerCameraTarget(
      plane,
      floorFn,
      cam.camYawDeg,
      cam.camPitchDeg,
      cam.chaseDist,
      cam.orbitYawDeg ?? 0,
      cam.orbitPitchDeg ?? 0,
      cam.orbitDistScale ?? 1,
    );
    const { sx, sy } = metricScaleAtZ(plane.z);
    const lookDir = normalizeVec3(
      (target.lookX - target.posX) * sx,
      target.lookY - target.posY,
      (target.lookZ - target.posZ) * sy,
      pBasis.right.x,
      pBasis.right.y,
      pBasis.right.z,
    );
    const wingUp = reducedMotion
      ? orthoUpFromForward(lookDir, { x: 0, y: 1, z: 0 }, pBasis.forward)
      : orthoUpFromForward(lookDir, pBasis.up, pBasis.forward);
    cam.camFwdX = lookDir.x;
    cam.camFwdY = lookDir.y;
    cam.camFwdZ = lookDir.z;
    cam.upX = wingUp.x;
    cam.upY = wingUp.y;
    cam.upZ = wingUp.z;
  } else if (useFree3DCam && plane.cameraMode === 'chase') {
    cam.fixedCamMode = 'chase';
    const { sx, sy } = metricScaleAtZ(plane.z);
    // Parallel-transport chase basis: zero gimbal lock through 360° vertical pitch loops AND smooth upright horizon for barrel rolls!
    let curFwd =
      Number.isFinite(cam.camFwdX) && Number.isFinite(cam.camFwdY) && Number.isFinite(cam.camFwdZ)
        ? normalizeVec3(cam.camFwdX as number, cam.camFwdY as number, cam.camFwdZ as number, pBasis.forward.x, pBasis.forward.y, pBasis.forward.z)
        : viewForward(cam.camYawDeg, cam.camPitchDeg);
    let curUp =
      Number.isFinite(cam.upX) && Number.isFinite(cam.upY) && Number.isFinite(cam.upZ)
        ? orthoUpFromForward(curFwd, { x: cam.upX as number, y: cam.upY as number, z: cam.upZ as number }, pBasis.right)
        : orthoUpFromForward(curFwd, { x: 0, y: 1, z: 0 }, pBasis.right);

    // Smoothly track aircraft nose direction without ever passing through a zero vector
    const fwdAlpha = 1 - Math.exp(-5.4 * dt);
    const dotF = curFwd.x * pBasis.forward.x + curFwd.y * pBasis.forward.y + curFwd.z * pBasis.forward.z;
    if (dotF < -0.95) {
      curFwd = normalizeVec3(
        curFwd.x + curUp.x * 0.25 * fwdAlpha,
        curFwd.y + curUp.y * 0.25 * fwdAlpha,
        curFwd.z + curUp.z * 0.25 * fwdAlpha,
        pBasis.forward.x,
        pBasis.forward.y,
        pBasis.forward.z,
      );
    } else {
      curFwd = normalizeVec3(
        curFwd.x + (pBasis.forward.x - curFwd.x) * fwdAlpha,
        curFwd.y + (pBasis.forward.y - curFwd.y) * fwdAlpha,
        curFwd.z + (pBasis.forward.z - curFwd.z) * fwdAlpha,
        pBasis.forward.x,
        pBasis.forward.y,
        pBasis.forward.z,
      );
    }

    // Parallel-transport previous camera up onto the new forward plane
    const ptUp = orthoUpFromForward(curFwd, curUp, pBasis.right);
    const nearVertical = smooth01(Math.abs(pBasis.forward.y), 0.35, 0.7);
    let desiredUp: { x: number; y: number; z: number };
    let upRate: number;
    if (ptUp.y > 0.25 && nearVertical < 0.35 && Math.abs(pBasis.forward.y) < 0.45) {
      // Horizontal flight or 360° barrel roll: keep horizon comfortably upright with subtle ±15° bank tilt so you watch the 787 roll
      const worldOrtho = orthoUpFromForward(curFwd, { x: 0, y: 1, z: 0 }, pBasis.right);
      const tiltRad = reducedMotion ? 0 : Math.sin(plane.bankDeg * RAD) * (15 * RAD);
      desiredUp = rotateAroundUnitAxis(worldOrtho, curFwd, -tiltRad);
      upRate = 3.6;
    } else {
      // Steep pitch / vertical loop / inverted over top: follow aircraft dorsal up smoothly with zero flip
      desiredUp = orthoUpFromForward(curFwd, pBasis.up, pBasis.right);
      upRate = 5.5;
    }
    const upAlpha = 1 - Math.exp(-upRate * dt);
    const dotU = ptUp.x * desiredUp.x + ptUp.y * desiredUp.y + ptUp.z * desiredUp.z;
    const blendedUp =
      dotU < -0.92
        ? orthoUpFromForward(curFwd, pBasis.up, pBasis.right)
        : orthoUpFromForward(
            curFwd,
            {
              x: ptUp.x + (desiredUp.x - ptUp.x) * upAlpha,
              y: ptUp.y + (desiredUp.y - ptUp.y) * upAlpha,
              z: ptUp.z + (desiredUp.z - ptUp.z) * upAlpha,
            },
            pBasis.right,
          );
    curUp = blendedUp;
    cam.camFwdX = curFwd.x;
    cam.camFwdY = curFwd.y;
    cam.camFwdZ = curFwd.z;
    cam.upX = curUp.x;
    cam.upY = curUp.y;
    cam.upZ = curUp.z;

    const effChaseDist = cam.chaseDist * clamp(cam.orbitDistScale ?? 1, 0.55, 2.5);
    const approachLift = plane.gearDeploy * 3.0;
    const upLift = AIRLINER_CHASE_HEIGHT + approachLift;
    const rawX = plane.x - (curFwd.x * effChaseDist) / sx + (curUp.x * upLift) / sx;
    const rawZ = plane.z - (curFwd.z * effChaseDist) / sy + (curUp.z * upLift) / sy;
    const floorCam = floorFn(rawX, rawZ);
    const rawY = Math.max(floorCam + 6, plane.y - curFwd.y * effChaseDist + curUp.y * upLift);
    const lookFwd = normalizeVec3(
      curFwd.x * 0.55 + pBasis.forward.x * 0.45,
      curFwd.y * 0.55 + pBasis.forward.y * 0.45,
      curFwd.z * 0.55 + pBasis.forward.z * 0.45,
      curFwd.x,
      curFwd.y,
      curFwd.z,
    );
    const horizLen = Math.hypot(curFwd.x, curFwd.z);
    if (horizLen > 1e-3) {
      cam.camYawDeg = wrapAngle360(Math.atan2(curFwd.x, -curFwd.z) / RAD);
    }
    cam.camPitchDeg = Math.asin(clamp(curFwd.y, -1, 1)) / RAD;
    // Derive equivalent camera roll angle for telemetry/HGS
    const camRight = {
      x: curFwd.y * curUp.z - curFwd.z * curUp.y,
      y: curFwd.z * curUp.x - curFwd.x * curUp.z,
      z: curFwd.x * curUp.y - curFwd.y * curUp.x,
    };
    const equivRoll = horizLen > 1e-3 ? wrapAngle180(Math.atan2(-camRight.y, curUp.y) / RAD) : cam.rollDeg;
    target = {
      posX: rawX,
      posY: rawY,
      posZ: rawZ,
      lookX: plane.x + (lookFwd.x * AIRLINER_CHASE_LOOK_AHEAD) / sx + (curUp.x * 1.5) / sx,
      lookY: plane.y + lookFwd.y * AIRLINER_CHASE_LOOK_AHEAD + curUp.y * 1.5,
      lookZ: plane.z + (lookFwd.z * AIRLINER_CHASE_LOOK_AHEAD) / sy + (curUp.z * 1.5) / sy,
      rollDeg: equivRoll,
    };
  } else {
    cam.fixedCamMode = plane.cameraMode;
    target = computeAirlinerCameraTarget(
      plane,
      floorFn,
      cam.camYawDeg,
      cam.camPitchDeg,
      cam.chaseDist,
      cam.orbitYawDeg ?? 0,
      cam.orbitPitchDeg ?? 0,
      cam.orbitDistScale ?? 1,
    );
    const useFree3DCockpit = !plane.assistEnabled && plane.phase === 'flying' && plane.cameraMode === 'cockpit';
    if (useFree3DCockpit) {
      // Smoothly track true 3D aircraft dorsal up in cockpit mode for gimbal-lock-free loops & rolls,
      // preserving up-vector continuity even while glancing around via cockpit head-look!
      const cosD = Math.cos(-2.6 * RAD);
      const sinD = Math.sin(-2.6 * RAD);
      let lookFwd = normalizeVec3(
        pBasis.forward.x * cosD + pBasis.up.x * sinD,
        pBasis.forward.y * cosD + pBasis.up.y * sinD,
        pBasis.forward.z * cosD + pBasis.up.z * sinD,
        pBasis.forward.x,
        pBasis.forward.y,
        pBasis.forward.z,
      );
      const headYaw = clamp(cam.orbitYawDeg ?? 0, -22, 22) * RAD;
      const headPitch = clamp(cam.orbitPitchDeg ?? 0, -10, 14) * RAD;
      if (Math.abs(headYaw) > 1e-4) {
        lookFwd = rotateAroundUnitAxis(lookFwd, pBasis.up, -headYaw);
      }
      if (Math.abs(headPitch) > 1e-4) {
        const pitchAxis = normalizeVec3(
          lookFwd.y * pBasis.up.z - lookFwd.z * pBasis.up.y,
          lookFwd.z * pBasis.up.x - lookFwd.x * pBasis.up.z,
          lookFwd.x * pBasis.up.y - lookFwd.y * pBasis.up.x,
          pBasis.right.x,
          pBasis.right.y,
          pBasis.right.z,
        );
        lookFwd = rotateAroundUnitAxis(lookFwd, pitchAxis, headPitch);
      }
      const targetUp = orthoUpFromForward(
        lookFwd,
        {
          x: pBasis.up.x * cosD - pBasis.forward.x * sinD,
          y: pBasis.up.y * cosD - pBasis.forward.y * sinD,
          z: pBasis.up.z * cosD - pBasis.forward.z * sinD,
        },
        pBasis.right,
      );
      const prevUp =
        Number.isFinite(cam.upX) && Number.isFinite(cam.upY) && Number.isFinite(cam.upZ)
          ? orthoUpFromForward(lookFwd, { x: cam.upX as number, y: cam.upY as number, z: cam.upZ as number }, pBasis.right)
          : targetUp;
      const alpha = reducedMotion ? 1 : 1 - Math.exp(-8.5 * dt);
      const nextUp = reducedMotion
        ? orthoUpFromForward(lookFwd, { x: 0, y: 1, z: 0 }, pBasis.right)
        : orthoUpFromForward(
            lookFwd,
            {
              x: prevUp.x + (targetUp.x - prevUp.x) * alpha,
              y: prevUp.y + (targetUp.y - prevUp.y) * alpha,
              z: prevUp.z + (targetUp.z - prevUp.z) * alpha,
            },
            pBasis.right,
          );
      cam.camFwdX = lookFwd.x;
      cam.camFwdY = lookFwd.y;
      cam.camFwdZ = lookFwd.z;
      cam.upX = nextUp.x;
      cam.upY = nextUp.y;
      cam.upZ = nextUp.z;
    } else {
      // Keep parallel-transport cache synced to standard Euler chase camera so switching Assist ON -> OFF never jumps
      const stdFwd = viewForward(cam.camYawDeg, cam.camPitchDeg);
      cam.camFwdX = stdFwd.x;
      cam.camFwdY = stdFwd.y;
      cam.camFwdZ = stdFwd.z;
      cam.upX = undefined;
      cam.upY = undefined;
      cam.upZ = undefined;
    }
  }
  let nextX = target.posX + cam.entryOx;
  let nextZ = target.posZ + cam.entryOz;
  const isCabinAttached = plane.cameraMode === 'cockpit' || plane.cameraMode === 'wing';
  const minCamClear = isCabinAttached ? 2 : 5;
  let nextY = Math.max(floorFn(nextX, nextZ) + minCamClear, target.posY + cam.entryOy);

  // Subtle multi-frequency touchdown impact / rollout rumble / reverse shudder / stall buffet / collision recoil
  let shakeLookX = 0;
  let shakeLookY = 0;
  let shakeLookZ = 0;
  let shakeRollDeg = 0;
  if (shakeMag > 0.002 && !reducedMotion && !isExternalFixedCam) {
    const t = cam.shakePhase as number;
    const { sx, sy } = metricScaleAtZ(plane.z);
    const camYawRad = (isCabinAttached ? plane.yawDeg : cam.camYawDeg) * RAD;
    const rightX = Math.cos(camYawRad);
    const rightZ = Math.sin(camYawRad);
    // Layered low-frequency airframe thump + mid-frequency concrete runway joints + high-frequency reverse/stall shudder
    const oscY = 0.50 * Math.sin(t * 17.3) + 0.32 * Math.sin(t * 37.9 + 1.1) + 0.18 * Math.sin(t * 69.1 + 2.4);
    const oscX = 0.52 * Math.sin(t * 13.7 + 0.7) + 0.30 * Math.sin(t * 31.3 + 2.2) + 0.18 * Math.sin(t * 61.7 + 0.3);
    const oscR = 0.60 * Math.sin(t * 15.1 + 1.7) + 0.40 * Math.sin(t * 43.3 + 0.5);
    const impulseDip = -(cam.shakeImpulse as number) * (isCabinAttached ? 0.065 : 0.22);

    const posAmpY = isCabinAttached ? 0.055 : 0.28;
    const posAmpX = isCabinAttached ? 0.035 : 0.16;
    const dxM = oscX * posAmpX * shakeMag;
    const dyM = oscY * posAmpY * shakeMag + impulseDip;
    nextX += (rightX * dxM) / sx;
    nextZ += (rightZ * dxM) / sy;
    nextY = Math.max(floorFn(nextX, nextZ) + minCamClear, nextY + dyM);

    const lookAmpY = isCabinAttached ? 1.55 : 0.95;
    const lookAmpX = isCabinAttached ? 0.95 : 0.65;
    const ldxM = oscX * lookAmpX * shakeMag;
    shakeLookX = (rightX * ldxM) / sx;
    shakeLookY = oscY * lookAmpY * shakeMag + impulseDip * (isCabinAttached ? 16 : 3.2);
    shakeLookZ = (rightZ * ldxM) / sy;
    shakeRollDeg = oscR * (isCabinAttached ? 0.85 : 0.55) * shakeMag;
  }

  if (collider && !isCabinAttached && !isExternalFixedCam) {
    const { sx: armSx, sy: armSy } = metricScaleAtZ(plane.z);
    const anchor = { x: plane.x, y: plane.y + 3, z: plane.z };
    const airCamDist = Math.hypot((nextX - anchor.x) * armSx, nextY - anchor.y, (nextZ - anchor.z) * armSy);
    const minArm = clamp(22 / Math.max(22, airCamDist), 0.14, 0.35);
    const armHit = collider.raycastSpringArm(anchor, { x: nextX, y: nextY, z: nextZ }, 1.6);
    const desiredArm = armHit.hit ? clamp(armHit.t - 0.03, minArm, 1) : 1;
    const armRate = desiredArm < (cam.armScale ?? 1) ? 22 : 4.5;
    cam.armScale = (cam.armScale ?? 1) + (desiredArm - (cam.armScale ?? 1)) * (1 - Math.exp(-armRate * dt));
    if (cam.armScale < 0.998) {
      nextX = anchor.x + (nextX - anchor.x) * cam.armScale;
      nextY = anchor.y + (nextY - anchor.y) * cam.armScale;
      nextZ = anchor.z + (nextZ - anchor.z) * cam.armScale;
    }
    const camPos = { x: nextX, y: nextY, z: nextZ };
    collider.resolveSphere(camPos, 1.8, { verticalRadius: 1.5 });
    nextX = camPos.x;
    nextY = Math.max(floorFn(camPos.x, camPos.z) + minCamClear, camPos.y);
    nextZ = camPos.z;
  } else {
    cam.armScale = 1;
  }

  cam.x = nextX;
  cam.y = nextY;
  cam.z = nextZ;

  cam.lookX = target.lookX + cam.entryLookOx + shakeLookX;
  cam.lookY = target.lookY + cam.entryLookOy + shakeLookY;
  cam.lookZ = target.lookZ + cam.entryLookOz + shakeLookZ;

  // Stationary external cameras (flyby/spotter) have zero observer velocity even on anchor/leap frames so Doppler never inverts
  if (isExternalFixedCam || cameraModeChanged) {
    cam.vx = 0;
    cam.vy = 0;
    cam.vz = 0;
  } else {
    cam.vx = (cam.x - prevX) / dt;
    cam.vy = (cam.y - prevY) / dt;
    cam.vz = (cam.z - prevZ) / dt;
  }

  const targetFov = reducedMotion || isCabinAttached
    ? 0
    : isExternalFixedCam
      ? externalTeleFov
      : smooth01(plane.speed, 110, AIRLINER_MAX_SPEED) * 5.5;
  const sf = stepCriticallyDampedSpring(cam.fovOffset, cam.fovVel, targetFov, 0, 4.2, dt);
  cam.fovOffset = reducedMotion ? 0 : sf.value;
  cam.fovVel = reducedMotion ? 0 : sf.velocity;

  if (reducedMotion) {
    cam.rollDeg = 0;
    cam.rollVel = 0;
  } else {
    const targetRoll = wrapAngle180(target.rollDeg + shakeRollDeg);
    const rollUnwrappedTarget = cam.rollDeg + wrapAngle180(targetRoll - cam.rollDeg);
    const rollOmega = plane.cameraMode === 'cockpit' && !plane.assistEnabled ? 7.5 : 3.8;
    const sr = stepCriticallyDampedSpring(cam.rollDeg, cam.rollVel, rollUnwrappedTarget, 0, rollOmega, dt);
    cam.rollDeg = wrapAngle180(sr.value);
    cam.rollVel = sr.velocity;
  }

  return cam;
}

/** Live cruise navigation & descent telemetry toward any target Japanese airport. */
export interface AirlinerFlightPlan {
  /** Destination IATA code (e.g. 'ITM', 'CTS', 'OKA'). */
  destCode: string;
  /** Destination AirportId (e.g. 'itami', 'newChitose', 'naha'). */
  destAirportId: AirportId;
  destNameJa: string;
  destNameEn: string;
  destRunwayId: string;
  destLat: number;
  destLon: number;
  destX: number;
  destZ: number;
  /** Great-circle geodesic distance to destination (km). */
  distanceKm: number;
  /** Compass heading to destination in [0, 360) degrees (0 = North, 90 = East). */
  bearingDeg: number;
  /** Relative bearing from aircraft heading in [-180, +180] degrees (+ = right, - = left). */
  relativeBearingDeg: number;
  /** Estimated time of arrival at current speed (seconds). */
  etaSec: number;
  /** 3.0° Top-of-Descent distance from current altitude to destination field elevation (km). */
  todDistanceKm: number;
  /** True when airborne within 15 km of TOD or already past TOD. */
  todActive: boolean;
  /** Aviation Flight Level (e.g. 280 for FL280) when altitude ASL >= 1,500 m, else null. */
  flightLevel: number | null;
}

/**
 * Pure flight-plan evaluator returning great-circle distance, compass & relative bearing,
 * ETA, 3.0° Top-of-Descent distance/alert, and Flight Level toward any of the 11 Japanese airports.
 */
export function evaluateFlightPlan(
  state: Pick<AirlinerFlightState, 'x' | 'y' | 'z' | 'yawDeg' | 'speed'> & { phase?: AirlinerPhase },
  destAirportCode: string,
  destRunwayId?: string,
  destElevationM?: number,
): AirlinerFlightPlan | null {
  const meta = resolveAirportMeta(destAirportCode);
  if (!meta) return null;

  const validRunways = getAirportApproachRunways(meta.id);
  const resolvedRunwayId =
    destRunwayId && validRunways.some((r) => r.runwayId === destRunwayId)
      ? destRunwayId
      : meta.defaultApproachRunwayId;

  const destLocal = toLocal(meta.lat, meta.lon);
  const src = fromLocal(state.x, state.z);

  const phi1 = src.lat * RAD;
  const phi2 = meta.lat * RAD;
  const dPhi = (meta.lat - src.lat) * RAD;
  const dLon = (meta.lon - src.lon) * RAD;
  const sinDPhi = Math.sin(dPhi * 0.5);
  const sinDLon = Math.sin(dLon * 0.5);
  const aHav = sinDPhi * sinDPhi + Math.cos(phi1) * Math.cos(phi2) * sinDLon * sinDLon;
  const centralAng = 2 * Math.atan2(Math.sqrt(aHav), Math.sqrt(Math.max(0, 1 - aHav)));
  const distanceKm = EARTH_MEAN_RADIUS_KM * centralAng;

  const yB = Math.sin(dLon) * Math.cos(phi2);
  const xB = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  const rawBearing = distanceKm < 1e-4 ? state.yawDeg : Math.atan2(yB, xB) / RAD;
  const bearingDeg = wrapAngle360(rawBearing);
  const relativeBearingDeg = wrapAngle180(bearingDeg - state.yawDeg);

  const effSpeed = Number.isFinite(state.speed) && state.speed >= 5 ? state.speed : AIRLINER_CRUISE_SPEED;
  const etaSec = distanceKm <= 1e-6 ? 0 : (distanceKm * 1000) / effSpeed;

  const destElev = Number.isFinite(destElevationM) ? (destElevationM as number) : meta.elevationM;
  const altToLoseM = Math.max(0, state.y - destElev);
  const todDistanceKm = altToLoseM / Math.tan(AIRLINER_GLIDESLOPE_DEG * RAD) / 1000;
  const isAirborne = state.phase === undefined || state.phase === 'flying';
  const todActive = isAirborne && altToLoseM > 50 && distanceKm <= todDistanceKm + 15;

  const flightLevel = state.y >= 1500 ? Math.round((state.y * METRES_TO_FEET) / 100) : null;

  return {
    destCode: meta.iata,
    destAirportId: meta.id,
    destNameJa: meta.ja,
    destNameEn: meta.en,
    destRunwayId: resolvedRunwayId,
    destLat: meta.lat,
    destLon: meta.lon,
    destX: destLocal.x,
    destZ: destLocal.z,
    distanceKm,
    bearingDeg,
    relativeBearingDeg,
    etaSec,
    todDistanceKm,
    todActive,
    flightLevel,
  };
}
