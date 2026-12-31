import type { Box } from './geo.ts';
import { M_PER_DEG_LAT, ORIGIN } from './geo.ts';
import { metricScaleAtLat } from './airports-data.ts';
import { viewForward } from './spacemouse-camera.ts';
import type { BuildingColliderQuery } from './building-collider.ts';
import {
  BIRD_SPEED_DEFAULT,
  BIRD_SPEED_MAX,
  BIRD_SPEED_MIN,
  clampBirdSpeed,
} from './flight-prefs.ts';

export { BIRD_SPEED_DEFAULT, BIRD_SPEED_MAX, BIRD_SPEED_MIN, clampBirdSpeed };

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function metricScaleAtZ(z: number): { sx: number; sy: number } {
  const lat = clamp(ORIGIN.lat - z / M_PER_DEG_LAT, 20, 50);
  return metricScaleAtLat(lat);
}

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

/** Pitch angle limits (degrees: + nose up / climb, - nose down / steep stoop dive). */
export const BIRD_PITCH_MIN_DEG = -60;
export const BIRD_PITCH_MAX_DEG = 52;
/** Maximum bank angle (degrees: + right wing down / knife-edge right carve). */
export const BIRD_BANK_MAX_DEG = 68;
/** Maximum turn rate at full bank (degrees per second). */
export const BIRD_YAW_RATE_DEG = 86;

/** Minimum clearance above smooth terrain during flight (metres). */
export const BIRD_MIN_CLEARANCE = 12;
/** Safe minimum altitude floor (m ASL) enforced when DEM terrain beneath the eagle is not yet loaded. */
export const BIRD_UNLOADED_MIN_ALTITUDE = 180;
/** Vertical band above minimum clearance where aerodynamic push-up begins (metres). */
export const BIRD_SOFT_CLEARANCE_BAND = 24;
/** Height of the eagle torso center above the perch surface when standing (metres). */
export const EAGLE_PERCH_HEIGHT = 0.72;
/** Horizontal collision radius of the eagle torso/wing core against 3D buildings (metres). */
export const EAGLE_COLLISION_RADIUS = 1.85;
/** Vertical collision half-height of the eagle against building roofs and elevated lintels (metres). */
export const EAGLE_COLLISION_VERT_RADIUS = 1.05;
/** Fallback altitude above ground when entering flight with non-finite camera altitude (metres). */
export const BIRD_ENTER_AGL = 120;
/** Height above ground up to which entering bird flight preserves the current camera altitude 1:1 (metres). */
export const BIRD_ENTER_SOFT_AGL = 300;
/** Smooth upper cap above ground when entering bird flight from very high aerial overlooks (metres). */
export const BIRD_ENTER_MAX_AGL = 460;
/** Duration of one 360-degree acrobatic barrel roll (seconds). */
export const BIRD_ROLL_DURATION_SEC = 0.62;
/** Margin inside travelBounds matching free-explore (metres). */
export const BIRD_BOUNDS_MARGIN = 500;
/** Distance inside the inner boundary where smooth turn-back starts (metres). */
export const BIRD_BOUNDS_TURN_ZONE = 900;
/** Golden Eagle soaring ceiling (metres), clearing Mt. Fuji's 3,776 m summit with headroom. */
export const BIRD_CEILING = 5200;
/** Extra FOV degrees added at full 1x boost (suppressed under prefers-reduced-motion). */
export const BIRD_BOOST_FOV_DEG = 8;
/** Maximum total dynamic FOV widening across speed, boost, low-altitude rush, and cloud fly-through. */
export const BIRD_MAX_FOV_OFFSET_DEG = 15;
/** Maximum camera bank angle (degrees) following full turn rate. */
export const BIRD_CAM_BANK_MAX_DEG = 17.5;

/** Chase camera rest offset behind and above the eagle (metres). */
export const BIRD_CHASE_DIST = 11.5;
export const BIRD_CHASE_HEIGHT = 2.0;
export const BIRD_CHASE_LOOK_AHEAD = 26;
/** Closer scenic chase distance when perched/landed (metres), keeping whole eagle & talons cleanly framed above HUD. */
export const EAGLE_PERCH_CHASE_DIST = 8.4;
export const EAGLE_PERCH_CHASE_HEIGHT = 2.05;

export const DEFAULT_BIRD_BOUNDS: Box = [-34000, -19000, 13000, 20000];

export type EagleFlightPhase = 'flying' | 'flaring' | 'landed' | 'takeoff';
export type BirdCameraMode = 'chase' | 'first-person' | 'cockpit';

export interface FlightStreamFocus {
  /** World coordinate (Kyoto tangent frame) to prioritize for terrain/city/collider streaming. */
  readonly focusWx: number;
  readonly focusWz: number;
  /** Unit lookahead heading (+x east, +z south). */
  readonly fwdX: number;
  readonly fwdZ: number;
  /** Recommended detail streaming priority mode. */
  readonly priority: 'low-turn' | 'cruise' | 'descent-runway';
  /** Lookahead distance in true metres. */
  readonly lookaheadM: number;
}

export interface BirdFlightOptions {
  /** Returns false while DEM elevation at (x, z) is still streaming in. */
  groundLoaded?: (x: number, z: number) => boolean;
  /** Safe minimum altitude floor (m ASL) while flying over unloaded DEM tiles. Defaults to BIRD_UNLOADED_MIN_ALTITUDE. */
  unloadedMinAltitudeM?: number;
}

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
  /** Street-bridging low-pass filtered building/canopy excess height above terrain (metres). */
  smoothBuildingHeight: number;
  /** Active acrobatic 360° barrel-roll direction (-1 = left, 0 = none, +1 = right). */
  rollDir: -1 | 0 | 1;
  /** Normalized barrel-roll progress in [0, 1]. */
  rollProgress: number;
  /** Additional visual roll angle in degrees from active barrel roll (0 when idle). */
  visualRollDeg: number;
  /** Instantaneous building collision impulse in [0, 1] for subtle audio/tactile feedback (decays to 0). */
  collisionBump?: number;
  /** Active eagle camera mode preserved across mid-flight atlas jumps. */
  cameraMode?: BirdCameraMode;
  /** True normal load factor in G: 1/cos(bank) + centripetal pull-up speed*pitchRateRad/9.81, clamped [0.25, 4.5]. */
  gLoad?: number;
  /** Single-frame trigger when transitioning into 'landed' perch state. */
  justLanded?: boolean;
  /** Single-frame trigger when launching into 'takeoff' state. */
  justTookOff?: boolean;
  /** Subtle airframe stoop buffet / landing impact / wall bump impulse in [0, 1]. */
  cameraShake?: number;
  /** Smooth wingbeat downstroke sympathetic impulse in [0, 1]. */
  wingbeatImpulse?: number;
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
  /** One-shot acrobatic barrel-roll trigger (-1 = roll left, +1 = roll right). */
  rollTrigger?: -1 | 0 | 1;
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
  /** Street-bridging smoothed rooftop excess height under the chase camera (metres). */
  smoothCamRoof: number;
  /** Spring-arm distance scale in (0, 1] pulling chase camera cleanly clear of intervening walls. */
  armScale?: number;
  /** Critically damped blend in [0, 1] between chase (0) and over-brow first-person soaring (1). */
  fpBlend?: number;
  /** Velocity of fpBlend critically damped spring. */
  fpBlendVel?: number;
  /** Horizon-damped pitch angle (degrees) for first-person / over-brow soaring. */
  fpPitchDeg?: number;
  /** Velocity of first-person pitch spring. */
  fpPitchVel?: number;
  /** Internal clock for deterministic procedural stoop buffet micro-dynamics. */
  shakeTime?: number;
  /** Critically damped perch landing settle dip offset (metres, <= 0). */
  landDip?: number;
  /** Velocity of landing settle dip spring. */
  landDipVel?: number;
  /** Critically damped wall collision recoil offset along camera back axis (metres, >= 0). */
  bumpRecoil?: number;
  /** Velocity of wall collision recoil spring. */
  bumpRecoilVel?: number;
  /** Active camera shake amplitude in [0, 1] (strictly 0 under reducedMotion). */
  shakeAmount?: number;
  /** Free 360° horizontal orbit offset around the eagle (degrees, or clamped head-look in first-person). */
  orbitYawDeg?: number;
  /** Free vertical orbit/look offset around the eagle (degrees). */
  orbitPitchDeg?: number;
  /** Chase distance multiplier from pinch/wheel zoom (`[0.48, 2.6]`, `1` = default). */
  orbitDistScale?: number;
  /** True while smoothly springing orbit & zoom back behind the eagle (double-tap / Home). */
  orbitReturning?: boolean;
  /** Last applied camera mode so switching chase <-> first-person resets orbit cleanly. */
  lastCameraMode?: BirdCameraMode;
}

/**
 * Estimate ridge/thermal updraft lift (m/s) from terrain slope and circling flight.
 * Returns 0 over flat level terrain so flat-ground kinematics remain predictable,
 * gentle lift (+0.4..+2.6 m/s) along Kyoto hills (Higashiyama, Arashiyama, Hiei), and
 * enhanced alpine thermals (wider 120 m ridge probe, up to 900 m AGL ceiling, up to 4.5 m/s)
 * over high mountains (`groundY > 800 m`, e.g. Mt. Fuji & Japanese Alps).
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
  const isAlpine = h0 > 800;
  const maxAgl = isAlpine ? 900 : 420;
  if (agl < 16 || agl > maxAgl) return 0;

  const { sx, sy } = metricScaleAtZ(z);
  // Sample local terrain gradient across 28 m true metres to detect mountain ridges.
  const span = 28;
  const dx28 = span / sx;
  const dz28 = span / sy;
  const gx = (terrainHeight(x + dx28, z) - terrainHeight(x - dx28, z)) / (span * 2);
  const gz = (terrainHeight(x, z + dz28) - terrainHeight(x, z - dz28)) / (span * 2);
  const slope28 = Math.hypot(gx, gz);
  const bankFactor = smooth01(Math.abs(bankDeg), 16, 36);

  if (!isAlpine) {
    const ridgeAltFactor = smooth01(agl, 16, 55) * (1 - smooth01(agl, 220, 420));
    const ridgeLift = smooth01(slope28, 0.14, 0.55) * 2.3 * ridgeAltFactor;
    const thermalLift = bankFactor * smooth01(slope28, 0.06, 0.25) * 0.9 * ridgeAltFactor;
    return clamp(ridgeLift + thermalLift, 0, 2.6);
  }

  // High-mountain alpine soaring (Mt. Fuji & Japanese Alps): add wider 120 m secondary slope probe,
  // extend effective AGL ceiling to 900 m, and boost max updraft lift up to 4.5 m/s.
  const spanWide = 120;
  const dx120 = spanWide / sx;
  const dz120 = spanWide / sy;
  const wgx = (terrainHeight(x + dx120, z) - terrainHeight(x - dx120, z)) / (spanWide * 2);
  const wgz = (terrainHeight(x, z + dz120) - terrainHeight(x, z - dz120)) / (spanWide * 2);
  const slope120 = Math.hypot(wgx, wgz);
  const slope = Math.max(slope28, slope120 * 1.05);

  const alpineBoost = Math.max(0.35, smooth01(h0, 800, 1500));
  const ridgeAltFactor = smooth01(agl, 16, 65) * (1 - smooth01(agl, 560, 900));
  const ridgeLift = smooth01(slope, 0.12, 0.50) * (2.3 + 1.85 * alpineBoost) * ridgeAltFactor;
  const thermalLift = bankFactor * smooth01(slope, 0.05, 0.22) * (0.9 + 0.7 * alpineBoost) * ridgeAltFactor;
  const maxLift = 2.6 + (4.5 - 2.6) * alpineBoost;
  return clamp(ridgeLift + thermalLift, 0, maxLift);
}

/**
 * Trigger an acrobatic 360-degree barrel roll in the given direction while airborne.
 * Returns true if the roll started (false if perched, flaring, or already mid-roll).
 */
export function triggerBirdBarrelRoll(state: BirdFlightState, dir: -1 | 1): boolean {
  if (state.phase !== 'flying' || state.rollDir !== 0) return false;
  state.rollDir = dir;
  state.rollProgress = 0;
  state.visualRollDeg = 0;
  // Give a crisp aerodynamic surge as the eagle snaps into the roll.
  state.swoopSpeed = clamp(state.swoopSpeed + 6.5, 0, 26);
  return true;
}

/**
 * Create the initial eagle state ahead of the current camera heading, preserving the
 * user's viewing altitude up to ~300 m AGL and gently compressing very high aerial views
 * toward ~460 m AGL so entry never plummets abruptly nor spawns too high.
 */
export function createInitialBirdState(
  camPos: { x: number; y: number; z: number },
  yawDeg: number,
  pitchDeg: number,
  surfaceHeight: (x: number, z: number) => number,
  bounds: Box = DEFAULT_BIRD_BOUNDS,
  speedMult = BIRD_SPEED_DEFAULT,
  terrainHeight?: (x: number, z: number) => number,
  collider?: BuildingColliderQuery,
): BirdFlightState {
  const safeYaw = wrapAngle360(Number.isFinite(yawDeg) ? yawDeg : 0);
  const safePitch = clamp(Number.isFinite(pitchDeg) ? pitchDeg * 0.45 : 0, -14, 14);
  const yawRad = safeYaw * RAD;
  const sinY = Math.sin(yawRad);
  const cosY = Math.cos(yawRad);

  const minX = bounds[0] + BIRD_BOUNDS_MARGIN;
  const maxX = bounds[2] - BIRD_BOUNDS_MARGIN;
  const minZ = bounds[1] + BIRD_BOUNDS_MARGIN;
  const maxZ = bounds[3] - BIRD_BOUNDS_MARGIN;

  const { sx: camSx, sy: camSy } = metricScaleAtZ(camPos.z);
  let spawnX = clamp(camPos.x + (sinY * BIRD_CHASE_DIST) / camSx, minX, maxX);
  let spawnZ = clamp(camPos.z - (cosY * BIRD_CHASE_DIST) / camSy, minZ, maxZ);
  const surfFloor = surfaceHeight(spawnX, spawnZ);
  const baseFloor = terrainHeight ? terrainHeight(spawnX, spawnZ) : surfFloor;
  const exactRoof = collider ? collider.roofHeightAt(spawnX, spawnZ, EAGLE_COLLISION_RADIUS) : null;
  const effectiveSurf = collider ? Math.max(baseFloor, exactRoof ?? -Infinity) : surfFloor;
  const buildingExtra = Math.max(0, effectiveSurf - baseFloor);
  const camAgl = camPos.y - baseFloor;

  let desiredAgl: number;
  if (!Number.isFinite(camAgl)) {
    desiredAgl = BIRD_ENTER_AGL;
  } else {
    const rawAgl = Math.max(BIRD_MIN_CLEARANCE + 10, camAgl - BIRD_CHASE_HEIGHT);
    if (rawAgl <= BIRD_ENTER_SOFT_AGL) {
      desiredAgl = rawAgl;
    } else {
      // Smoothly compress very high overlooks (Atago 540 m, Daimonji 834 m, aerial 1500 m)
      // toward a comfortable soaring band (~360..460 m AGL) without a jarring drop to 120 m.
      const excess = rawAgl - BIRD_ENTER_SOFT_AGL;
      desiredAgl =
        BIRD_ENTER_SOFT_AGL +
        (BIRD_ENTER_MAX_AGL - BIRD_ENTER_SOFT_AGL) * (1 - Math.exp(-excess / 340));
    }
  }
  const safeMinY = Math.max(baseFloor + BIRD_MIN_CLEARANCE + 4, effectiveSurf + 4);
  const maxSpawnY = Math.max(BIRD_CEILING - 20, safeMinY);
  let spawnY = clamp(baseFloor + desiredAgl, safeMinY, maxSpawnY);
  if (collider) {
    const spawnPos = { x: spawnX, y: spawnY, z: spawnZ };
    collider.resolveSphere(spawnPos, EAGLE_COLLISION_RADIUS + 0.4, { verticalRadius: EAGLE_COLLISION_VERT_RADIUS + 0.4 });
    spawnX = clamp(spawnPos.x, minX, maxX);
    spawnZ = clamp(spawnPos.z, minZ, maxZ);
    const minResolvedY = baseFloor + BIRD_MIN_CLEARANCE;
    spawnY = clamp(spawnPos.y, minResolvedY, Math.max(BIRD_CEILING - 20, minResolvedY));
  }

  const speed = BIRD_BASE_SPEED * clampBirdSpeed(speedMult);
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
    swoopSpeed: 0,
    boostBlend: 0,
    flapPhase: 0,
    flapAmp: 0,
    vx: (fwd.x * speed) / spawnScale.sx,
    vy: fwd.y * speed,
    vz: (fwd.z * speed) / spawnScale.sy,
    phase: 'flying',
    thermalLift: 0,
    diveTuck: 0,
    spreadBrake: 0,
    tailFan: 0.3,
    tailPitch: 0,
    wingLoad: 0.15,
    perchBlend: 0,
    phaseTime: 0,
    smoothBuildingHeight: buildingExtra,
    rollDir: 0,
    rollProgress: 0,
    visualRollDeg: 0,
    collisionBump: 0,
    cameraMode: 'chase',
    gLoad: 1,
    justLanded: false,
    justTookOff: false,
    cameraShake: 0,
    wingbeatImpulse: 0,
  };
}

/**
 * Construct a safe resumed airborne eagle state after a mid-flight map/atlas jump
 * (e.g. flying in Kyoto -> clicking Mt. Fuji or Sapporo), preserving heading, soaring speed,
 * and camera mode while guaranteeing safe clearance above `groundY`.
 */
export function computeResumedEagleSpawn(
  wx: number,
  wz: number,
  groundY: number,
  prevState: Pick<BirdFlightState, 'yawDeg' | 'speed' | 'cameraMode'>,
  aglM = BIRD_ENTER_AGL,
): BirdFlightState {
  const safeWx = Number.isFinite(wx) ? wx : 0;
  const safeWz = Number.isFinite(wz) ? wz : 0;
  const safeGroundY = Number.isFinite(groundY) ? groundY : 0;
  const safeYaw = wrapAngle360(Number.isFinite(prevState.yawDeg) ? prevState.yawDeg : 0);

  const minAirSpeed = BIRD_BASE_SPEED * BIRD_SPEED_MIN;
  const maxAirSpeed = BIRD_BASE_SPEED * BIRD_SPEED_MAX * BIRD_BOOST_MULT;
  const safeSpeed =
    Number.isFinite(prevState.speed) && prevState.speed > 1
      ? clamp(prevState.speed, minAirSpeed, maxAirSpeed)
      : BIRD_BASE_SPEED;

  const minSafeAgl = Math.max(BIRD_MIN_CLEARANCE + 18, 30);
  const desiredAgl = Number.isFinite(aglM) ? Math.max(minSafeAgl, aglM) : BIRD_ENTER_AGL;
  const minSafeY = safeGroundY + minSafeAgl;
  const maxSafeY = Math.max(BIRD_CEILING - 20, safeGroundY + BIRD_MIN_CLEARANCE + 180);
  const spawnY = clamp(safeGroundY + desiredAgl, minSafeY, maxSafeY);

  const fwd = viewForward(safeYaw, 0);
  const { sx, sy } = metricScaleAtZ(safeWz);
  return {
    x: safeWx,
    y: spawnY,
    z: safeWz,
    yawDeg: safeYaw,
    pitchDeg: 0,
    bankDeg: 0,
    speed: safeSpeed,
    swoopSpeed: 0,
    boostBlend: 0,
    flapPhase: 0,
    flapAmp: 0,
    vx: (fwd.x * safeSpeed) / sx,
    vy: 0,
    vz: (fwd.z * safeSpeed) / sy,
    phase: 'flying',
    thermalLift: 0,
    diveTuck: 0,
    spreadBrake: 0,
    tailFan: 0.3,
    tailPitch: 0,
    wingLoad: 0.15,
    perchBlend: 0,
    phaseTime: 0,
    smoothBuildingHeight: 0,
    rollDir: 0,
    rollProgress: 0,
    visualRollDeg: 0,
    collisionBump: 0,
    cameraMode: prevState.cameraMode ?? 'chase',
    gLoad: 1,
    justLanded: false,
    justTookOff: false,
    cameraShake: 0,
    wingbeatImpulse: 0,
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
 * Predict the eagle's streaming focus along its live curved turning arc in true WGS84 metres.
 * Sharp banks (`|bankDeg| > 10`) or low altitude switch to `'low-turn'` and bias the focus
 * closer along the actual curved corridor so terrain, rooftops, and building colliders load
 * ahead of the turning wing rather than along an obsolete straight tangent.
 */
export function computeEagleStreamFocus(
  state: BirdFlightState,
  lookaheadSec = 2.6,
  groundY?: number,
): FlightStreamFocus {
  const safeX = Number.isFinite(state.x) ? state.x : 0;
  const safeY = Number.isFinite(state.y) ? state.y : BIRD_ENTER_AGL;
  const safeZ = Number.isFinite(state.z) ? state.z : 0;
  const safeYaw = wrapAngle360(Number.isFinite(state.yawDeg) ? state.yawDeg : 0);
  const safePitch = clamp(Number.isFinite(state.pitchDeg) ? state.pitchDeg : 0, BIRD_PITCH_MIN_DEG, BIRD_PITCH_MAX_DEG);
  const safeBank = clamp(Number.isFinite(state.bankDeg) ? state.bankDeg : 0, -BIRD_BANK_MAX_DEG, BIRD_BANK_MAX_DEG);
  const safeSpeed = Number.isFinite(state.speed) ? Math.max(0, state.speed) : BIRD_BASE_SPEED;
  const safeLookaheadSec = Number.isFinite(lookaheadSec) ? clamp(lookaheadSec, 0.25, 8) : 2.6;
  const { sx, sy } = metricScaleAtZ(safeZ);
  const yawRad = safeYaw * RAD;

  const estAgl =
    typeof groundY === 'number' && Number.isFinite(groundY)
      ? Math.max(0, safeY - groundY)
      : Math.max(0, safeY - (Number.isFinite(state.smoothBuildingHeight) ? state.smoothBuildingHeight : 0));

  const absBank = Math.abs(safeBank);
  const isAirborneCruise = state.phase === 'flying' || !state.phase;
  const isLowAgl = estAgl <= 120;
  const isSharpBank = absBank > 10;
  const isLowTurn = !isAirborneCruise || isLowAgl || isSharpBank;
  const priority: FlightStreamFocus['priority'] = isLowTurn ? 'low-turn' : 'cruise';

  if (state.phase === 'landed' || safeSpeed < 1) {
    const idleLookM = 18;
    const fwdX = Math.sin(yawRad);
    const fwdZ = -Math.cos(yawRad);
    return {
      focusWx: safeX + (fwdX * idleLookM) / sx,
      focusWz: safeZ + (fwdZ * idleLookM) / sy,
      fwdX,
      fwdZ,
      priority: 'low-turn',
      lookaheadM: idleLookM,
    };
  }

  // Bias lookahead closer along the turning arc during low-altitude or sharply banked flight
  // so rooftop landing surfaces and obstacle colliders stay prioritized immediately ahead of the wing.
  const bankSharpness = smooth01(absBank, 10, BIRD_BANK_MAX_DEG);
  const lowFactor = isLowAgl ? 1 - smooth01(estAgl, 24, 120) : 0;
  const phaseBias = state.phase === 'flaring' ? 0.14 : state.phase === 'takeoff' ? 0.08 : 0;
  const closeBias = isLowTurn
    ? clamp(0.84 - 0.18 * bankSharpness - 0.14 * lowFactor - phaseBias, 0.45, 0.85)
    : 1.0;
  const effectiveSec = safeLookaheadSec * closeBias;

  const pitchCos = Math.max(0.45, Math.cos(safePitch * RAD));
  const horizSpeed = Math.max(8, safeSpeed * pitchCos);

  const boostBlend = clamp(Number.isFinite(state.boostBlend) ? state.boostBlend : 0, 0, 1);
  const turnBoost = state.phase === 'flaring' ? 1 : 1 + 0.14 * boostBlend;
  const omega = computeEagleYawRateDeg(safeBank) * turnBoost * RAD;

  let dxM: number;
  let dzM: number;
  if (Math.abs(omega) < 1e-4) {
    const dist = horizSpeed * effectiveSec;
    dxM = Math.sin(yawRad) * dist;
    dzM = -Math.cos(yawRad) * dist;
  } else {
    // Cap angular integration at 95 deg so sustained full-bank carving stays strictly forward
    // into the turning corridor instead of curling back behind the eagle.
    const maxTurnRad = 95 * RAD;
    const tArc = Math.min(effectiveSec, maxTurnRad / Math.abs(omega));
    const endYaw = yawRad + omega * tArc;
    dxM = (horizSpeed / omega) * (Math.cos(yawRad) - Math.cos(endYaw));
    dzM = (horizSpeed / omega) * (Math.sin(yawRad) - Math.sin(endYaw));
  }

  let lookaheadM = Math.hypot(dxM, dzM);
  let fwdX: number;
  let fwdZ: number;
  if (lookaheadM > 1e-4) {
    fwdX = dxM / lookaheadM;
    fwdZ = dzM / lookaheadM;
  } else {
    fwdX = Math.sin(yawRad);
    fwdZ = -Math.cos(yawRad);
    lookaheadM = 12;
    dxM = fwdX * lookaheadM;
    dzM = fwdZ * lookaheadM;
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
  collider?: BuildingColliderQuery,
  options?: BirdFlightOptions | ((x: number, z: number) => boolean),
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
  if (!Number.isFinite(state.smoothBuildingHeight)) state.smoothBuildingHeight = 0;
  if (state.rollDir !== -1 && state.rollDir !== 1) state.rollDir = 0;
  if (!Number.isFinite(state.rollProgress)) state.rollProgress = 0;
  if (!Number.isFinite(state.visualRollDeg)) state.visualRollDeg = 0;
  let gLoad = Number.isFinite(state.gLoad) ? (state.gLoad as number) : 1;
  let cameraShake = Number.isFinite(state.cameraShake) ? (state.cameraShake as number) : 0;
  let wingbeatImpulse = Number.isFinite(state.wingbeatImpulse) ? (state.wingbeatImpulse as number) : 0;
  state.gLoad = gLoad;
  state.cameraShake = cameraShake;
  state.wingbeatImpulse = wingbeatImpulse;
  state.collisionBump = 0;
  state.justLanded = false;
  state.justTookOff = false;

  const prevPitchDeg = Number.isFinite(state.pitchDeg) ? state.pitchDeg : 0;
  state.phaseTime += dt;

  const speedMult = clampBirdSpeed(input.speedMult);
  const rawSteerX = Number.isFinite(input.steerX) ? clamp(input.steerX, -1, 1) : 0;
  const rawSteerY = Number.isFinite(input.steerY) ? clamp(input.steerY, -1, 1) : 0;
  const braking = Boolean(input.brake);
  const hasSeparateTerrain = typeof terrainHeight === 'function';
  const baseTerrainFn = terrainHeight ?? surfaceHeight;
  const groundLoadedFn = typeof options === 'function' ? options : options?.groundLoaded;
  const unloadedMinAlt =
    typeof options === 'object' && options && Number.isFinite(options.unloadedMinAltitudeM)
      ? Math.max(BIRD_MIN_CLEARANCE + 20, options.unloadedMinAltitudeM as number)
      : BIRD_UNLOADED_MIN_ALTITUDE;
  const isGroundLoaded = (x: number, z: number): boolean => (groundLoadedFn ? Boolean(groundLoadedFn(x, z)) : true);
  const { sx, sy } = metricScaleAtZ(state.z);

  /** Exact perchable elevation directly beneath (x, z), preferring exact 3D building rooftops when collider is active. */
  const exactPerchSurfaceAt = (x: number, z: number, maxRefY = Infinity) => {
    if (!collider) return surfaceHeight(x, z);
    const groundY = baseTerrainFn(x, z);
    const roofY = collider.roofHeightAt(x, z, 0.7, maxRefY);
    return roofY !== null ? Math.max(groundY, roofY) : groundY;
  };

  // ── 1. LANDED / PERCHED STATE ─────────────────────────────────────────────
  if (state.phase === 'landed') {
    const floorHere = exactPerchSurfaceAt(state.x, state.z, state.y + 3);
    state.y = isGroundLoaded(state.x, state.z)
      ? floorHere + EAGLE_PERCH_HEIGHT
      : Math.max(state.y, floorHere + EAGLE_PERCH_HEIGHT);
    state.speed = 0;
    state.swoopSpeed = 0;
    state.vx = 0;
    state.vy = 0;
    state.vz = 0;
    state.boostBlend *= Math.exp(-6 * dt);
    state.bankDeg *= Math.exp(-8 * dt);
    state.pitchDeg *= Math.exp(-8 * dt);
    state.thermalLift = 0;
    state.rollDir = 0;
    state.rollProgress = 0;
    state.visualRollDeg = 0;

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
    gLoad += (1 - gLoad) * (1 - Math.exp(-10 * dt));
    wingbeatImpulse *= Math.exp(-9 * dt);
    if (wingbeatImpulse < 0.002) wingbeatImpulse = 0;
    cameraShake *= Math.exp(-8.5 * dt);
    if (cameraShake < 0.002) cameraShake = 0;
    state.gLoad = gLoad;
    state.wingbeatImpulse = wingbeatImpulse;
    state.cameraShake = cameraShake;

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
      state.justTookOff = true;
      state.gLoad = 1.45;
      state.wingbeatImpulse = 0.85;
      state.cameraShake = Math.max(cameraShake, 0.24);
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
    state.x = clamp(state.x + (fwd.x * state.speed * dt) / sx, minX, maxX);
    state.z = clamp(state.z + (fwd.z * state.speed * dt) / sy, minZ, maxZ);
    const launchLift = 7.5 + Math.max(0, Math.sin(state.flapPhase)) * 3.5;
    const takeoffFloor = baseTerrainFn(state.x, state.z);
    const takeoffCeiling = Math.max(BIRD_CEILING, takeoffFloor + BIRD_MIN_CLEARANCE + 200);
    state.y = Math.min(takeoffCeiling, state.y + (fwd.y * state.speed + launchLift) * dt);
    if (collider) {
      const nextPos = { x: state.x, y: state.y, z: state.z };
      collider.sweepSphere(
        { x: prevX, y: prevY, z: prevZ },
        nextPos,
        EAGLE_COLLISION_RADIUS,
        { verticalRadius: EAGLE_COLLISION_VERT_RADIUS },
      );
      state.x = clamp(nextPos.x, minX, maxX);
      state.z = clamp(nextPos.z, minZ, maxZ);
      const colFloor = baseTerrainFn(state.x, state.z);
      const colMinY = colFloor + EAGLE_PERCH_HEIGHT;
      const colMaxY = Math.max(BIRD_CEILING, colFloor + BIRD_MIN_CLEARANCE + 200);
      state.y = clamp(nextPos.y, colMinY, colMaxY);
    }
    const nextFloor = exactPerchSurfaceAt(state.x, state.z, state.y + 4);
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

    const takeoffCosBank = Math.max(0.22, Math.cos(state.bankDeg * RAD));
    const takeoffPitchRateRad = ((state.pitchDeg - prevPitchDeg) * RAD) / dt;
    const rawTakeoffG = clamp(1 / takeoffCosBank + (state.speed * takeoffPitchRateRad) / 9.81, 0.25, 4.5);
    gLoad += (rawTakeoffG - gLoad) * (1 - Math.exp(-9 * dt));
    const takeoffBeat = Math.pow(Math.max(0, -Math.cos(state.flapPhase)), 1.35) * state.flapAmp;
    wingbeatImpulse += (takeoffBeat - wingbeatImpulse) * (1 - Math.exp(-14 * dt));
    cameraShake *= Math.exp(-7.5 * dt);
    if (cameraShake < 0.002) cameraShake = 0;
    state.gLoad = clamp(gLoad, 0.25, 4.5);
    state.wingbeatImpulse = clamp(wingbeatImpulse, 0, 1);
    state.cameraShake = clamp(cameraShake, 0, 1);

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

  const hereLoaded = isGroundLoaded(state.x, state.z);
  const floorHere = exactPerchSurfaceAt(state.x, state.z, state.y + 6);
  const aglHere = state.y - floorHere;

  // Decide whether to enter or sustain landing flare:
  // Triggered explicitly by holding Brake/Land near the ground/rooftops/trees, OR by flying
  // gently slow (speed slider <= 0.75x or speed < 17 m/s) while descending softly without boost.
  // Reject landing/perching attempts whenever DEM beneath the eagle is not yet loaded.
  const canApproachLand =
    hereLoaded &&
    !input.boost &&
    (braking
      ? aglHere < 48
      : speedMult <= 0.75 && state.speed < 17.5 && aglHere < 18 && rawSteerY >= -0.2);

  if (state.phase === 'flaring') {
    if (!hereLoaded || input.boost || aglHere > 54 || (!braking && rawSteerY > 0.55 && aglHere > 8)) {
      state.phase = 'flying';
      state.phaseTime = 0;
    }
  } else if (canApproachLand) {
    state.phase = 'flaring';
    state.phaseTime = 0;
  }

  const isFlaring = state.phase === 'flaring';
  if (isFlaring) {
    state.rollDir = 0;
    state.rollProgress = 0;
    state.visualRollDeg = 0;
  } else if (input.rollTrigger === -1 || input.rollTrigger === 1) {
    triggerBirdBarrelRoll(state, input.rollTrigger);
  }

  // Advance active 360° barrel roll with silky quintic ease-in-out S-curve.
  let rollActive = 0;
  let rollSideSlip = 0;
  if (state.rollDir !== 0) {
    state.rollProgress = Math.min(1, state.rollProgress + dt / BIRD_ROLL_DURATION_SEC);
    const u = state.rollProgress;
    const ease = u * u * u * (u * (u * 6 - 15) + 10);
    state.visualRollDeg = state.rollDir * 360 * ease;
    rollActive = Math.sin(Math.PI * u);
    // Subtle lateral corkscrew swoop during the barrel roll
    rollSideSlip = state.rollDir * rollActive * 9.5;
    if (state.rollProgress >= 1) {
      state.rollDir = 0;
      state.rollProgress = 0;
      state.visualRollDeg = 0;
    }
  }

  // 1. Bounds turn-back blends smoothly over user steering near map boundaries.
  const turnBack = computeBoundsTurnBack(state.x, state.z, state.yawDeg, bounds);
  const effectiveSteerX =
    turnBack.weight > 0.01
      ? rawSteerX * (1 - turnBack.weight) + turnBack.steer * turnBack.weight
      : rawSteerX;

  // 2. Bank angle with snappy carving response (extra snap on left<->right reversals) & smooth auto-levelling.
  const maxBank = isFlaring ? 24 : BIRD_BANK_MAX_DEG;
  if (Math.abs(effectiveSteerX) > 0.01) {
    const targetBank = clamp(effectiveSteerX, -1, 1) * maxBank;
    const reversing = targetBank * state.bankDeg < -25;
    const bankRate = isFlaring ? 6.5 : reversing ? 12.5 : 9.0;
    state.bankDeg += (targetBank - state.bankDeg) * (1 - Math.exp(-bankRate * dt));
  } else {
    state.bankDeg *= Math.exp(-(isFlaring ? 5.2 : 3.6) * dt);
    if (Math.abs(state.bankDeg) < 0.02) state.bankDeg = 0;
  }
  state.bankDeg = clamp(state.bankDeg, -BIRD_BANK_MAX_DEG, BIRD_BANK_MAX_DEG);

  // Boosted carving grants slightly tighter acrobatic turn authority.
  const turnBoost = isFlaring ? 1 : 1 + 0.14 * state.boostBlend;
  const yawRate = computeEagleYawRateDeg(state.bankDeg) * turnBoost;
  state.yawDeg = wrapAngle360(state.yawDeg + yawRate * dt);

  // 3. Pitch angle with wide acrobatic stoop/climb limits, steep-bank nose-down tendency, and flare pitch-up.
  const bankAbs = Math.abs(state.bankDeg);
  // Steep banks gently drop the nose slightly (~-2.4° at full bank) unless the player holds pitch input.
  const steepBankNoseBias = !isFlaring && Math.abs(rawSteerY) < 0.05 ? -smooth01(bankAbs, 20, BIRD_BANK_MAX_DEG) * 2.5 : 0;
  if (isFlaring) {
    const flarePitch = 8 + (1 - smooth01(aglHere, 1, 14)) * 10 + rawSteerY * 8;
    state.pitchDeg += (clamp(flarePitch, -6, 22) - state.pitchDeg) * (1 - Math.exp(-4.2 * dt));
  } else if (Math.abs(rawSteerY) > 0.01) {
    const targetPitch = rawSteerY >= 0 ? rawSteerY * BIRD_PITCH_MAX_DEG : rawSteerY * -BIRD_PITCH_MIN_DEG;
    const pitchRate = rawSteerY * state.pitchDeg < -25 ? 7.8 : 5.8;
    state.pitchDeg += (targetPitch - state.pitchDeg) * (1 - Math.exp(-pitchRate * dt));
  } else {
    state.pitchDeg += (steepBankNoseBias - state.pitchDeg) * (1 - Math.exp(-1.75 * dt));
    if (Math.abs(state.pitchDeg) < 0.02 && Math.abs(steepBankNoseBias) < 0.01) state.pitchDeg = 0;
  }

  const yawRad = state.yawDeg * RAD;
  const sinY = Math.sin(yawRad);
  const cosY = Math.cos(yawRad);
  const terrainHere = hasSeparateTerrain ? baseTerrainFn(state.x, state.z) : floorHere;

  // Softly level pitch near the altitude ceiling so we glide under BIRD_CEILING smoothly.
  const effectiveCeilingHere = Math.max(BIRD_CEILING, terrainHere + BIRD_MIN_CLEARANCE + 200);
  const ceilingHeadroom = effectiveCeilingHere - state.y;
  if (ceilingHeadroom < 140 && state.pitchDeg > 0) {
    const maxClimbNearCeiling = BIRD_PITCH_MAX_DEG * smooth01(ceilingHeadroom, 0, 140);
    state.pitchDeg = Math.min(state.pitchDeg, maxClimbNearCeiling);
  }
  // Symmetrically level nose-down pitch near the unloaded-DEM floor so the eagle levels out
  // cleanly instead of diving nose-down against the safety cushion over streaming mountain tiles.
  if (!hereLoaded && !isFlaring) {
    const unloadedHeadroom = state.y - unloadedMinAlt;
    if (unloadedHeadroom < 68 && state.pitchDeg < 0) {
      const maxDiveNearUnloaded = BIRD_PITCH_MIN_DEG * smooth01(unloadedHeadroom, BIRD_SOFT_CLEARANCE_BAND * 0.5, 68);
      state.pitchDeg = Math.max(state.pitchDeg, maxDiveNearUnloaded);
    }
  }

  // 4. Anticipatory terrain clearance + building collision mode:
  // When a real 3D BuildingColliderQuery is supplied, skip artificial rooftop lift cushions so
  // flying over roofs or down narrow avenues glides completely level with ZERO vertical bouncing,
  // while actual 3D building walls/roofs collide cleanly in step 7!

  const useSmoothRoofCushion = hasSeparateTerrain && !collider;
  const rawBuildingHere = useSmoothRoofCushion ? Math.max(0, floorHere - terrainHere) : 0;
  if (useSmoothRoofCushion) {
    const bx1 = state.x + (sinY * 22) / sx;
    const bz1 = state.z - (cosY * 22) / sy;
    const bx2 = state.x + (sinY * 46) / sx;
    const bz2 = state.z - (cosY * 46) / sy;
    const bAhead1 = Math.max(0, surfaceHeight(bx1, bz1) - baseTerrainFn(bx1, bz1));
    const bAhead2 = Math.max(0, surfaceHeight(bx2, bz2) - baseTerrainFn(bx2, bz2));
    const corridorBuilding = Math.max(rawBuildingHere, bAhead1 * 0.92, bAhead2 * 0.78);
    const bRate = corridorBuilding > state.smoothBuildingHeight ? 2.8 : 0.75;
    state.smoothBuildingHeight += (corridorBuilding - state.smoothBuildingHeight) * (1 - Math.exp(-bRate * dt));
  } else {
    state.smoothBuildingHeight = 0;
  }

  let softLiftVy = 0;
  if (!isFlaring) {
    const look1 = Math.max(24, state.speed * 0.75);
    const look2 = Math.max(58, state.speed * 1.65);
    const ax1 = state.x + (sinY * look1) / sx;
    const az1 = state.z - (cosY * look1) / sy;
    const ax2 = state.x + (sinY * look2) / sx;
    const az2 = state.z - (cosY * look2) / sy;
    const unloadedTerrainFloor = unloadedMinAlt - BIRD_MIN_CLEARANCE;
    const safeHereTerrain = hereLoaded ? terrainHere : Math.max(terrainHere, unloadedTerrainFloor);
    const rawAhead1 = baseTerrainFn(ax1, az1);
    const rawAhead2 = baseTerrainFn(ax2, az2);
    const terrAhead1 = isGroundLoaded(ax1, az1) ? rawAhead1 : Math.max(rawAhead1, unloadedTerrainFloor);
    const terrAhead2 = isGroundLoaded(ax2, az2) ? rawAhead2 : Math.max(rawAhead2, unloadedTerrainFloor);
    const anticipatedTerrain = Math.max(safeHereTerrain, terrAhead1 - 3, terrAhead2 - 12);
    const safeTerrainY = anticipatedTerrain + BIRD_MIN_CLEARANCE;

    const marginAboveTerrain = state.y - safeTerrainY;
    if (marginAboveTerrain < BIRD_SOFT_CLEARANCE_BAND) {
      const cushion = 1 - clamp(marginAboveTerrain / BIRD_SOFT_CLEARANCE_BAND, 0, 1);
      const cushionSq = cushion * cushion;
      const minRecoveryPitch = cushionSq * 22;
      if (state.pitchDeg < minRecoveryPitch) {
        const pullAlpha = 1 - Math.exp(-(4.5 + 8 * cushion) * dt);
        state.pitchDeg += (minRecoveryPitch - state.pitchDeg) * pullAlpha;
      }
      softLiftVy = cushionSq * Math.max(18, state.speed * 0.45);
    }

    // Fallback gentle cushion only when no 3D building collider is available.
    if (useSmoothRoofCushion && state.smoothBuildingHeight > 1) {
      const roofTargetY = terrainHere + state.smoothBuildingHeight + 5;
      const roofMargin = state.y - roofTargetY;
      if (roofMargin < 14) {
        const roofCushion = 1 - clamp(roofMargin / 14, 0, 1);
        const gentleRoofLift = roofCushion * roofCushion * 11;
        softLiftVy = Math.max(softLiftVy, gentleRoofLift);
      }
    }
  } else {
    // While flaring to land, check immediately ahead so we hop cleanly onto a rooftop instead of clipping its side wall.
    const aheadWall = exactPerchSurfaceAt(state.x + (sinY * 10) / sx, state.z - (cosY * 10) / sy, state.y + 8);
    if (aheadWall > state.y + 1.5 && aheadWall < state.y + 7.5) {
      softLiftVy = clamp((aheadWall + 2.2 - state.y) * 3.2, 4, 16);
    }
  }
  state.pitchDeg = clamp(state.pitchDeg, BIRD_PITCH_MIN_DEG, BIRD_PITCH_MAX_DEG);

  // 5. Speed, exhilarating dive-swoop energy exchange, braking airspeed bleed, boost smoothing, and cloud tailwind.
  const boostTarget = input.boost ? 1 : 0;
  const boostRate = input.boost ? 7.2 : 4.2;
  state.boostBlend += (boostTarget - state.boostBlend) * (1 - Math.exp(-boostRate * dt));
  if (state.boostBlend < 0.001) state.boostBlend = 0;
  if (state.boostBlend > 0.999) state.boostBlend = 1;

  const sinPitch = Math.sin(state.pitchDeg * RAD);
  const maxSwoop = 22 * clamp(speedMult, 0.7, 1.8);
  let swoopLiftVy = 0;
  if (isFlaring || braking) {
    state.swoopSpeed *= Math.exp(-3.4 * dt);
    if (state.swoopSpeed < 0.02) state.swoopSpeed = 0;
  } else if (state.pitchDeg < -2) {
    // Steep dives rapidly accumulate kinetic stoop energy.
    const diveGain = -sinPitch * (20 + 0.28 * state.speed);
    state.swoopSpeed = clamp(state.swoopSpeed + diveGain * dt, 0, maxSwoop);
  } else if (state.pitchDeg > 2) {
    // Pulling up trades dive momentum into an exhilarating zoom-climb surge.
    if (state.swoopSpeed > 0.01) {
      swoopLiftVy = state.swoopSpeed * sinPitch * 1.15;
      state.swoopSpeed *= Math.exp(-(1.35 + 2.15 * sinPitch) * dt);
      if (state.swoopSpeed < 0.02) state.swoopSpeed = 0;
    }
  } else if (state.swoopSpeed > 0) {
    // Level glide carries dive momentum smoothly across the valley before settling.
    state.swoopSpeed *= Math.exp(-0.55 * dt);
    if (state.swoopSpeed < 0.02) state.swoopSpeed = 0;
  }

  const cloudRush = clamp(Number.isFinite(input.cloudRush) ? (input.cloudRush ?? 0) : 0, 0, 1);
  const pitchSpeedFactor = 1 - sinPitch * 0.22;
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
  state.speed += (targetSpeed - state.speed) * (1 - Math.exp(-(isFlaring ? 3.8 : 6.2) * dt));

  // 6. Soaring vertical physics: gentle glide sink offset by ridge/thermal lift & climbing wingbeats.
  const ridgeHeight = baseTerrainFn;
  const thermalLift =
    isFlaring || !hereLoaded
      ? 0
      : computeEagleThermalLift(
          state.x,
          state.y,
          state.z,
          state.bankDeg,
          ridgeHeight,
          terrainHere,
        );
  state.thermalLift += (thermalLift - state.thermalLift) * (1 - Math.exp(-3.0 * dt));

  let soaringVy = 0;
  if (isFlaring) {
    // Controlled flare descent slowing gently right before touching the perch.
    const desiredSink = -(1.4 + 2.8 * smooth01(aglHere, 2.0, 22));
    soaringVy = desiredSink - Math.sin(state.pitchDeg * RAD) * state.speed;
  } else {
    const glideFactor = (1 - state.boostBlend) * (1 - smooth01(state.pitchDeg, 2.5, 12));
    const effFloorForGlide = hereLoaded
      ? terrainHere + state.smoothBuildingHeight
      : Math.max(terrainHere, unloadedMinAlt - BIRD_MIN_CLEARANCE);
    const smoothAgl = state.y - effFloorForGlide;
    const lowFade = smooth01(smoothAgl, BIRD_MIN_CLEARANCE + 4, BIRD_MIN_CLEARANCE + 28);
    const bankLoss = 1 - Math.cos(state.bankDeg * RAD);
    const glideSink = (0.72 + bankLoss * 1.9 + (braking ? 1.8 : 0)) * glideFactor * lowFade;
    soaringVy = state.thermalLift - glideSink;
  }

  // 7. Integrate position and enforce smooth-terrain clearance / touchdown / ceiling / bounds invariants.
  const fwd = viewForward(state.yawDeg, state.pitchDeg);
  const rightX = cosY;
  const rightZ = sinY;
  const vx = fwd.x * state.speed + rightX * rollSideSlip;
  const vy = fwd.y * state.speed + softLiftVy + swoopLiftVy + soaringVy;
  const vz = fwd.z * state.speed + rightZ * rollSideSlip;

  const minX = bounds[0] + BIRD_BOUNDS_MARGIN;
  const maxX = bounds[2] - BIRD_BOUNDS_MARGIN;
  const minZ = bounds[1] + BIRD_BOUNDS_MARGIN;
  const maxZ = bounds[3] - BIRD_BOUNDS_MARGIN;

  const prevX = state.x;
  const prevY = state.y;
  const prevZ = state.z;

  state.x = clamp(state.x + (vx * dt) / sx, minX, maxX);
  state.z = clamp(state.z + (vz * dt) / sy, minZ, maxZ);
  state.y += vy * dt;

  // 7b. Exact 3D swept building collision: slide cleanly along walls, glide over roofs, duck under torii/bridges!
  let landedRoofY: number | null = null;
  if (collider) {
    const nextPos = { x: state.x, y: state.y, z: state.z };
    const colVertR = isFlaring ? EAGLE_PERCH_HEIGHT : EAGLE_COLLISION_VERT_RADIUS;
    const colRes = collider.sweepSphere(
      { x: prevX, y: prevY, z: prevZ },
      nextPos,
      EAGLE_COLLISION_RADIUS,
      { verticalRadius: colVertR },
    );
    if (colRes.hit) {
      state.x = clamp(nextPos.x, minX, maxX);
      state.z = clamp(nextPos.z, minZ, maxZ);
      state.y = nextPos.y;

      if (colRes.hitSide) {
        // Deflect heading smoothly along wall tangent so grazing glides effortlessly and head-on hits never stick.
        const hLen = Math.hypot(colRes.nx, colRes.nz);
        if (hLen > 1e-4) {
          const wnx = colRes.nx / hLen;
          const wnz = colRes.nz / hLen;
          const fwdX = Math.sin(state.yawDeg * RAD);
          const fwdZ = -Math.cos(state.yawDeg * RAD);
          const inward = -(fwdX * wnx + fwdZ * wnz);
          if (inward > 0.02) {
            // Two wall tangent candidates: (-wnz, wnx) and (wnz, -wnx). Pick the side aligned with current flight/bank.
            const t1x = -wnz, t1z = wnx;
            const dot1 = fwdX * t1x + fwdZ * t1z;
            const sideSign =
              Math.abs(dot1) > 0.14
                ? Math.sign(dot1)
                : Math.abs(state.bankDeg) > 4
                  ? Math.sign(state.bankDeg)
                  : 1;
            const tx = t1x * sideSign;
            const tz = t1z * sideSign;
            // Bias slightly outward from the wall so the eagle curves cleanly away rather than scraping forever.
            const escapeX = tx * 0.94 + wnx * 0.34;
            const escapeZ = tz * 0.94 + wnz * 0.34;
            const targetYaw = wrapAngle360(Math.atan2(escapeX, -escapeZ) / RAD);
            const yawErr = wrapAngle180(targetYaw - state.yawDeg);
            const deflectAlpha = 1 - Math.exp(-(9 + 18 * inward) * dt);
            state.yawDeg = wrapAngle360(state.yawDeg + yawErr * deflectAlpha);
            // Speed bleeds gently proportional to head-on impact angle (glancing keeps momentum).
            const speedKeep = clamp(1 - inward * inward * 0.24, 0.72, 0.99);
            state.speed = Math.max(BIRD_BASE_SPEED * speedMult * 0.45, state.speed * speedKeep);
            state.swoopSpeed *= clamp(1 - inward * 0.45, 0.45, 1);
            if (!isFlaring && state.pitchDeg < -2 && inward > 0.45) {
              state.pitchDeg += (4 - state.pitchDeg) * (1 - Math.exp(-8 * dt));
            }
            state.collisionBump = Math.max(
              state.collisionBump ?? 0,
              clamp(inward * (state.speed / 26), 0.14, 1),
            );
          }
        }
      }

      if (colRes.hitTop) {
        if (isFlaring && Number.isFinite(colRes.roofY)) {
          landedRoofY = colRes.roofY;
        } else if (!isFlaring && state.pitchDeg < 0) {
          state.pitchDeg += (3 - state.pitchDeg) * (1 - Math.exp(-12 * dt));
        }
      }

      if (colRes.hitBottom && state.pitchDeg > -2) {
        state.pitchDeg = Math.min(state.pitchDeg, -2);
        state.collisionBump = Math.max(state.collisionBump ?? 0, 0.22);
      }
    }
  }

  const nextLoaded = isGroundLoaded(state.x, state.z);
  const nextTerrain = hasSeparateTerrain ? baseTerrainFn(state.x, state.z) : surfaceHeight(state.x, state.z);
  const nextSurface = collider
    ? Math.max(nextTerrain, landedRoofY ?? collider.roofHeightAt(state.x, state.z, 0.7, state.y + 3) ?? -Infinity)
    : surfaceHeight(state.x, state.z);
  if (isFlaring && nextLoaded) {
    const perchY = nextSurface + EAGLE_PERCH_HEIGHT;
    if ((landedRoofY !== null || state.y <= perchY + 0.18) && softLiftVy < 1) {
      // Touchdown! Land smoothly and stand perched on the exact terrain or building rooftop.
      state.y = perchY;
      state.phase = 'landed';
      state.phaseTime = 0;
      state.speed = 0;
      state.vx = 0;
      state.vy = 0;
      state.vz = 0;
      state.bankDeg = 0;
      state.pitchDeg = 0;
      state.rollDir = 0;
      state.rollProgress = 0;
      state.visualRollDeg = 0;
      state.justLanded = true;
      state.gLoad = 1.55;
      state.wingbeatImpulse = 0;
      state.cameraShake = 0.55;
      return state;
    }
    if (state.y < perchY) state.y = perchY;
  } else {
    if (isFlaring && !nextLoaded) {
      state.phase = 'flying';
      state.phaseTime = 0;
    }
    // Hard floor uses smooth terrain, plus a safe minimum altitude hold over unloaded DEM tiles
    // so the eagle never nose-dives toward 0 m sea level before mountain elevation streams in.
    const loadedMinY = nextTerrain + BIRD_MIN_CLEARANCE;
    const unloadedGuardY = Math.min(unloadedMinAlt, Math.max(loadedMinY, prevY));
    const minY = nextLoaded ? loadedMinY : Math.max(loadedMinY, unloadedGuardY);
    if (state.y < minY) {
      state.y = minY;
      if (state.pitchDeg < 2) state.pitchDeg = 2;
    }
  }
  const effectiveMaxY = Math.max(BIRD_CEILING, nextTerrain + BIRD_MIN_CLEARANCE + 200);
  if (state.y > effectiveMaxY) {
    state.y = effectiveMaxY;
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

  // True normal load factor (G): 1/cos(bank) + centripetal pull-up (speed * pitchRateRad / 9.81), clamped [0.25, 4.5].
  const cosBank = Math.max(0.22, Math.cos(state.bankDeg * RAD));
  const pitchRateRad = ((state.pitchDeg - prevPitchDeg) * RAD) / dt;
  const rawGLoad = clamp(1 / cosBank + (state.speed * pitchRateRad) / 9.81, 0.25, 4.5);
  const gRate = rawGLoad > gLoad ? 12.0 : 7.5;
  gLoad = clamp(gLoad + (rawGLoad - gLoad) * (1 - Math.exp(-gRate * dt)), 0.25, 4.5);
  state.gLoad = gLoad;

  // Smooth aerodynamic posture telemetry for the eagle rig:
  // - diveTuck: high-speed stoop sweeps wings back and narrows tail
  // - spreadBrake: slowing/flaring spreads wings wide & splays slotted primaries
  // - tailFan & tailPitch: broad fanned tail in turns/thermals/flare, narrow in dives
  // - wingLoad: upward wingtip flex driven by real centripetal G-load, turns, thermals, and flare
  const targetDiveTuck = clamp(
    rawDiveTuck + rollActive * 0.42 + smooth01(state.speed, 44, 72) * 0.35 * (1 - (isFlaring ? 1 : 0)),
    0,
    1,
  );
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
  const gLoadFlex = smooth01(gLoad, 1.12, 3.4) * 0.62;
  const gLoadUnload = (1 - smooth01(gLoad, 0.35, 0.92)) * 0.12;
  const targetWingLoad = clamp(
    0.18 +
      smooth01(bankAbs, 8, 42) * 0.36 +
      gLoadFlex -
      gLoadUnload +
      smooth01(state.thermalLift, 0.2, 2.2) * 0.35 +
      targetSpread * 0.3 -
      targetDiveTuck * 0.16,
    0,
    1,
  );

  const poseAlpha = 1 - Math.exp(-5.8 * dt);
  const wingLoadAlpha = 1 - Math.exp(-(targetWingLoad > state.wingLoad ? 7.8 : 5.8) * dt);
  state.diveTuck += (targetDiveTuck - state.diveTuck) * poseAlpha;
  state.spreadBrake += (targetSpread - state.spreadBrake) * poseAlpha;
  state.tailFan += (targetTailFan - state.tailFan) * poseAlpha;
  state.tailPitch += (targetTailPitch - state.tailPitch) * poseAlpha;
  state.wingLoad += (targetWingLoad - state.wingLoad) * wingLoadAlpha;

  // Tactile flight telemetry: downstroke sympathetic impulse & high-speed stoop / bump shake.
  const rawBeat =
    state.flapAmp > 0.02
      ? Math.pow(Math.max(0, -Math.cos(state.flapPhase)), 1.35) * state.flapAmp
      : 0;
  const beatRate = rawBeat > wingbeatImpulse ? 18 : 9;
  wingbeatImpulse = clamp(
    wingbeatImpulse + (rawBeat - wingbeatImpulse) * (1 - Math.exp(-beatRate * dt)),
    0,
    1,
  );
  if (wingbeatImpulse < 0.002 && rawBeat === 0) wingbeatImpulse = 0;
  state.wingbeatImpulse = wingbeatImpulse;

  const stoopBuffet =
    state.diveTuck > 0.55 && state.speed > 38
      ? smooth01(state.diveTuck, 0.55, 0.95) * smooth01(state.speed, 38, 72) * 0.52
      : 0;
  const highGBuffet =
    gLoad > 2.6 && state.speed > 38
      ? smooth01(gLoad, 2.6, 4.3) * smooth01(state.speed, 38, 65) * 0.36
      : 0;
  const bumpShake = (state.collisionBump ?? 0) * 0.95;
  const decayedShake = cameraShake * Math.exp(-8.5 * dt);
  cameraShake = clamp(Math.max(decayedShake, stoopBuffet, highGBuffet, bumpShake), 0, 1);
  if (cameraShake < 0.002 && stoopBuffet === 0 && highGBuffet === 0 && bumpShake === 0) {
    cameraShake = 0;
  }
  state.cameraShake = cameraShake;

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

/** Adjust free 360° orbit offset around the eagle (full 360° in `chase`, clamped head-look in `first-person`). */
export function orbitBirdChaseCamera(
  cam: BirdChaseCameraState,
  dYawDeg: number,
  dPitchDeg: number,
  cameraMode: BirdCameraMode = 'chase',
): void {
  if (!Number.isFinite(dYawDeg) || !Number.isFinite(dPitchDeg)) return;
  cam.orbitReturning = false;
  if (cameraMode === 'first-person' || cameraMode === 'cockpit') {
    cam.orbitYawDeg = clamp((cam.orbitYawDeg ?? 0) + dYawDeg, -58, 58);
    cam.orbitPitchDeg = clamp((cam.orbitPitchDeg ?? 0) + dPitchDeg, -26, 26);
    return;
  }
  cam.orbitYawDeg = wrapAngle180((cam.orbitYawDeg ?? 0) + dYawDeg);
  cam.orbitPitchDeg = clamp((cam.orbitPitchDeg ?? 0) + dPitchDeg, -34, 66);
}

/** Zoom the eagle chase camera smoothly in/out (`scaleFactor < 1` zooms closer, `> 1` pulls farther out). */
export function zoomBirdChaseCamera(
  cam: BirdChaseCameraState,
  scaleFactor: number,
): void {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return;
  cam.orbitReturning = false;
  const cur = Number.isFinite(cam.orbitDistScale) ? (cam.orbitDistScale as number) : 1;
  cam.orbitDistScale = clamp(cur * scaleFactor, 0.48, 2.6);
}

/** Smoothly spring free orbit angles & zoom back behind the eagle (triggered by upper double-tap, double-click, or Home). */
export function resetBirdChaseOrbit(cam: BirdChaseCameraState): void {
  cam.orbitReturning = true;
}

/** Compute desired over-brow first-person soaring camera pose cleanly ahead/above the eagle's crest. */
function computeBirdFirstPersonTarget(
  bird: BirdFlightState,
  fpPitchDeg: number,
  sx: number,
  sy: number,
  orbitYawDeg = 0,
  orbitPitchDeg = 0,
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
  const yawRad = bird.yawDeg * RAD;
  const pitchRad = bird.pitchDeg * RAD;
  const sinY = Math.sin(yawRad);
  const cosY = Math.cos(yawRad);
  const cosP = Math.cos(pitchRad);
  const sinP = Math.sin(pitchRad);

  // Forward along eagle flight axis (-Z at yaw=0) and pitch-aligned local up above skull/brow.
  const fx = sinY * cosP;
  const fy = sinP;
  const fz = -cosY * cosP;
  const ux = -sinY * sinP;
  const uy = cosP;
  const uz = cosY * sinP;

  const browFwd = 0.68 * (1 - 0.35 * perch);
  const browUp = 0.34 + 0.24 * perch;
  const posX = bird.x + (fx * browFwd + ux * browUp) / sx;
  const posY = bird.y + fy * browFwd + uy * browUp;
  const posZ = bird.z + (fz * browFwd + uz * browUp) / sy;

  // Crisp horizon-damped gaze with gentle anticipatory look-into-turn yaw lead + optional head-look offset.
  const lookYawOffset = clamp(orbitYawDeg, -58, 58);
  const lookPitchOffset = clamp(orbitPitchDeg, -26, 26);
  const lookYaw = wrapAngle360(bird.yawDeg + bird.bankDeg * 0.08 * (1 - perch) + lookYawOffset);
  const lookFwd = viewForward(lookYaw, clamp(fpPitchDeg + lookPitchOffset, -68, 62));
  const lookAhead = 180;
  return {
    posX,
    posY,
    posZ,
    lookX: posX + (lookFwd.x * lookAhead) / sx,
    lookY: posY + lookFwd.y * lookAhead,
    lookZ: posZ + (lookFwd.z * lookAhead) / sy,
    rollDeg: clamp(bird.bankDeg * 0.52, -38, 38) * (1 - perch),
  };
}

/** Compute pure chase-camera anchor behind and slightly above the eagle using angular coordinates. */
function computeBirdChaseSlotTarget(
  bird: BirdFlightState,
  surfaceHeight: (x: number, z: number) => number,
  camYawDeg: number,
  camPitchDeg: number,
  chaseDist: number,
  terrainHeight?: (x: number, z: number) => number,
  smoothCamRoof?: number,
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
  const { sx, sy } = metricScaleAtZ(bird.z);
  const perch = clamp(bird.perchBlend ?? 0, 0, 1);
  const effDist = chaseDist * clamp(orbitDistScale, 0.48, 2.6);
  const chaseHeight = BIRD_CHASE_HEIGHT + (EAGLE_PERCH_CHASE_HEIGHT - BIRD_CHASE_HEIGHT) * perch;
  const minCamClear = 5 - 3.6 * perch;
  const fwd = viewForward(camYawDeg, camPitchDeg);
  const rawX = bird.x - (fwd.x * effDist) / sx;
  const rawZ = bird.z - (fwd.z * effDist) / sy;
  const baseFloorCam = terrainHeight
    ? terrainHeight(rawX, rawZ) + (smoothCamRoof !== undefined ? smoothCamRoof * 0.65 : 0)
    : surfaceHeight(rawX, rawZ);
  const rawY = Math.max(baseFloorCam + minCamClear, bird.y - fwd.y * effDist + chaseHeight);

  const lookYaw = wrapAngle360(camYawDeg + wrapAngle180(bird.yawDeg - camYawDeg) * 0.65);
  // Climbing never tilts the view past ~10° up, so the horizon (not only sky) stays in frame.
  const lookPitch = Math.min(BIRD_CHASE_MAX_LOOK_UP_DEG, camPitchDeg + (bird.pitchDeg - camPitchDeg) * 0.5);
  const lookFwd = viewForward(lookYaw, lookPitch);
  const lookAhead = BIRD_CHASE_LOOK_AHEAD * (1 - 0.45 * perch);
  const baseLookX = bird.x + (lookFwd.x * lookAhead) / sx;
  const baseLookY = bird.y + lookFwd.y * lookAhead + 0.45;
  const baseLookZ = bird.z + (lookFwd.z * lookAhead) / sy;
  const baseRoll = bird.bankDeg * 0.10 * (1 - perch);

  const orbitMag = Math.hypot(orbitYawDeg, orbitPitchDeg);
  if (orbitMag > 0.05) {
    // Smoothly blend from tail-chase framing into a 360° spherical orbit centered on the eagle.
    const obBlend = smooth01(orbitMag, 0, 12);
    const azRad = wrapAngle360(camYawDeg + orbitYawDeg) * RAD;
    const elRad = clamp(10 + orbitPitchDeg, -34, 68) * RAD;
    const cosEl = Math.cos(elRad);
    const offX = -Math.sin(azRad) * cosEl * effDist;
    const offZ = Math.cos(azRad) * cosEl * effDist;
    const offY = Math.sin(elRad) * effDist;
    const orbX = bird.x + offX / sx;
    const orbZ = bird.z + offZ / sy;
    const orbFloorCam = terrainHeight
      ? terrainHeight(orbX, orbZ) + (smoothCamRoof !== undefined ? smoothCamRoof * 0.65 : 0)
      : surfaceHeight(orbX, orbZ);
    const orbY = Math.max(orbFloorCam + minCamClear, bird.y + 0.35 + offY);
    const posX = rawX + (orbX - rawX) * obBlend;
    const posZ = rawZ + (orbZ - rawZ) * obBlend;
    const posFloorCam = terrainHeight
      ? terrainHeight(posX, posZ) + (smoothCamRoof !== undefined ? smoothCamRoof * 0.65 : 0)
      : surfaceHeight(posX, posZ);
    const posY = Math.max(posFloorCam + minCamClear, rawY + (orbY - rawY) * obBlend);
    return {
      posX,
      posY,
      posZ,
      lookX: baseLookX + (bird.x - baseLookX) * obBlend,
      lookY: baseLookY + (bird.y + 0.35 - baseLookY) * obBlend,
      lookZ: baseLookZ + (bird.z - baseLookZ) * obBlend,
      rollDeg: baseRoll * (1 - obBlend),
    };
  }

  return {
    posX: rawX,
    posY: rawY,
    posZ: rawZ,
    lookX: baseLookX,
    lookY: baseLookY,
    lookZ: baseLookZ,
    // Keep horizon calm with a subtle 10% sympathetic bank lean.
    rollDeg: baseRoll,
  };
}

/** Compute desired chase-camera (or over-brow first-person) anchor for the eagle. */
export function computeBirdChaseTarget(
  bird: BirdFlightState,
  surfaceHeight: (x: number, z: number) => number,
  camYawDeg = bird.yawDeg,
  camPitchDeg = chaseCamPitch(bird.pitchDeg),
  chaseDist = BIRD_CHASE_DIST,
  terrainHeight?: (x: number, z: number) => number,
  smoothCamRoof?: number,
): {
  posX: number;
  posY: number;
  posZ: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  rollDeg: number;
} {
  if (bird.cameraMode === 'first-person' || bird.cameraMode === 'cockpit') {
    const { sx, sy } = metricScaleAtZ(bird.z);
    const perch = clamp(bird.perchBlend ?? 0, 0, 1);
    const fpPitch = perch > 0.5 ? -5 : clamp(bird.pitchDeg * 0.82 - 2.2, -55, 42);
    return computeBirdFirstPersonTarget(bird, fpPitch, sx, sy);
  }
  return computeBirdChaseSlotTarget(
    bird,
    surfaceHeight,
    camYawDeg,
    camPitchDeg,
    chaseDist,
    terrainHeight,
    smoothCamRoof,
  );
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
  const { sx: initSx, sy: initSy } = metricScaleAtZ(camPos.z);
  const lookDist = BIRD_CHASE_DIST + BIRD_CHASE_LOOK_AHEAD;
  const initLookX = camPos.x + (dx * lookDist) / initSx;
  const initLookY = camPos.y + dy * lookDist;
  const initLookZ = camPos.z + (dz * lookDist) / initSy;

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
    smoothCamRoof: 0,
    armScale: 1,
    fpBlend: bird?.cameraMode === 'first-person' || bird?.cameraMode === 'cockpit' ? 1 : 0,
    fpBlendVel: 0,
    fpPitchDeg: bird ? clamp(bird.pitchDeg * 0.82 - 2.2, -55, 42) : 0,
    fpPitchVel: 0,
    shakeTime: 0,
    landDip: 0,
    landDipVel: 0,
    bumpRecoil: 0,
    bumpRecoilVel: 0,
    shakeAmount: 0,
    orbitYawDeg: 0,
    orbitPitchDeg: 0,
    orbitDistScale: 1,
    orbitReturning: false,
    lastCameraMode: bird?.cameraMode ?? 'chase',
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

/** Wingtip vapour ribbon opacity in [0, 1] during hard turns, boost, barrel rolls, high-G pull-ups, or high-speed swoops. */
export function computeWingtipTrailIntensity(params: {
  bankDeg: number;
  boostBlend: number;
  speed: number;
  rollActive?: number;
  gLoad?: number;
}): number {
  const absBank = Math.abs(Number.isFinite(params.bankDeg) ? params.bankDeg : 0);
  const boost = clamp(Number.isFinite(params.boostBlend) ? params.boostBlend : 0, 0, 1);
  const speed = Number.isFinite(params.speed) ? Math.max(0, params.speed) : 0;
  const roll = clamp(Number.isFinite(params.rollActive) ? (params.rollActive ?? 0) : 0, 0, 1);
  const gLoad = Number.isFinite(params.gLoad) ? Math.max(0, params.gLoad as number) : 1;

  const turnPart = smooth01(absBank, 18, 46) * smooth01(speed, 16, 36);
  const boostPart = smooth01(boost, 0.14, 0.85) * 0.85;
  const fastPart = smooth01(speed, 44, 88) * 0.62;
  const rollPart = roll * 0.95;
  const gLoadPart = smooth01(gLoad, 1.55, 3.2) * smooth01(speed, 22, 46) * 0.96;
  return clamp(Math.max(turnPart, boostPart, fastPart, rollPart, gLoadPart), 0, 1);
}

/** Step the critically damped angular chase / over-brow first-person camera behind or atop the eagle. */
export function stepBirdChaseCamera(
  cam: BirdChaseCameraState,
  bird: BirdFlightState,
  dtSec: number,
  surfaceHeight: (x: number, z: number) => number,
  reducedMotion: boolean,
  cloudRush = 0,
  terrainHeight?: (x: number, z: number) => number,
  collider?: BuildingColliderQuery,
): BirdChaseCameraState {
  const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
  if (dt <= 0) return cam;
  if (!Number.isFinite(cam.smoothCamRoof)) cam.smoothCamRoof = 0;
  if (!Number.isFinite(cam.armScale)) cam.armScale = 1;
  if (!Number.isFinite(cam.orbitYawDeg)) cam.orbitYawDeg = 0;
  if (!Number.isFinite(cam.orbitPitchDeg)) cam.orbitPitchDeg = 0;
  if (!Number.isFinite(cam.orbitDistScale)) cam.orbitDistScale = 1;
  const activeCamMode: BirdCameraMode = bird.cameraMode ?? 'chase';
  if (cam.lastCameraMode !== undefined && cam.lastCameraMode !== activeCamMode) {
    cam.orbitYawDeg = 0;
    cam.orbitPitchDeg = 0;
    cam.orbitDistScale = 1;
    cam.orbitReturning = false;
  }
  cam.lastCameraMode = activeCamMode;
  if (cam.orbitReturning) {
    const retAlpha = reducedMotion ? 1 : 1 - Math.exp(-6.5 * dt);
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
  let fpBlend = Number.isFinite(cam.fpBlend)
    ? (cam.fpBlend as number)
    : bird.cameraMode === 'first-person' || bird.cameraMode === 'cockpit'
      ? 1
      : 0;
  let fpBlendVel = Number.isFinite(cam.fpBlendVel) ? (cam.fpBlendVel as number) : 0;
  let fpPitchDeg = Number.isFinite(cam.fpPitchDeg) ? (cam.fpPitchDeg as number) : clamp(bird.pitchDeg * 0.82 - 2.2, -55, 42);
  let fpPitchVel = Number.isFinite(cam.fpPitchVel) ? (cam.fpPitchVel as number) : 0;
  let shakeTime = Number.isFinite(cam.shakeTime) ? (cam.shakeTime as number) : 0;
  let landDip = Number.isFinite(cam.landDip) ? (cam.landDip as number) : 0;
  let landDipVel = Number.isFinite(cam.landDipVel) ? (cam.landDipVel as number) : 0;
  let bumpRecoil = Number.isFinite(cam.bumpRecoil) ? (cam.bumpRecoil as number) : 0;
  let bumpRecoilVel = Number.isFinite(cam.bumpRecoilVel) ? (cam.bumpRecoilVel as number) : 0;

  const prevX = cam.x;
  const prevY = cam.y;
  const prevZ = cam.z;
  const perch = clamp(bird.perchBlend ?? 0, 0, 1);
  const flaring = bird.phase === 'flaring' ? 1 : 0;
  const isFirstPerson = bird.cameraMode === 'first-person' || bird.cameraMode === 'cockpit';

  // Critically damped entry/exit transition between chase (0) and over-brow first-person soaring (1).
  const targetFp = isFirstPerson ? 1 : 0;
  if (fpBlend !== targetFp || fpBlendVel !== 0) {
    const sfp = stepCriticallyDampedSpring(fpBlend, fpBlendVel, targetFp, 0, 6.4, dt);
    fpBlend = clamp(sfp.value, 0, 1);
    fpBlendVel = sfp.velocity;
    if (Math.abs(fpBlend - targetFp) < 0.001 && Math.abs(fpBlendVel) < 0.005) {
      fpBlend = targetFp;
      fpBlendVel = 0;
    }
  }
  cam.fpBlend = fpBlend;
  cam.fpBlendVel = fpBlendVel;

  // Horizon-damped first-person pitch spring (crisp canyon/rooftop sightline without pitch jitter).
  const targetFpPitch = perch > 0.5 ? -5 : clamp(bird.pitchDeg * 0.82 - 2.2, -55, 42);
  const sFpPitch = stepCriticallyDampedSpring(fpPitchDeg, fpPitchVel, targetFpPitch, 0, 9.2, dt);
  fpPitchDeg = clamp(sFpPitch.value, -56, 44);
  fpPitchVel = sFpPitch.velocity;
  cam.fpPitchDeg = fpPitchDeg;
  cam.fpPitchVel = fpPitchVel;

  // Angular critically damped springs keep the eagle framed smoothly across turns, flare, and perch.
  const turnBoost = flaring ? 1 : 1 + 0.14 * bird.boostBlend;
  const birdYawRate = computeEagleYawRateDeg(bird.bankDeg) * turnBoost;
  const yawDiff = wrapAngle180(cam.camYawDeg - bird.yawDeg);
  const syaw = stepCriticallyDampedSpring(yawDiff, cam.camYawVel, 0, -birdYawRate * 0.42, perch > 0.5 ? 4.8 : 7.8, dt);
  cam.camYawDeg = wrapAngle360(bird.yawDeg + syaw.value);
  cam.camYawVel = syaw.velocity;

  const targetPitch = perch > 0.5 ? -8 : chaseCamPitch(bird.pitchDeg);
  const spitch = stepCriticallyDampedSpring(cam.camPitchDeg, cam.camPitchVel, targetPitch, 0, 6.2, dt);
  cam.camPitchDeg = clamp(spitch.value, -48, 48);
  cam.camPitchVel = spitch.velocity;

  const baseDist =
    BIRD_CHASE_DIST * (1 - perch) +
    EAGLE_PERCH_CHASE_DIST * perch -
    flaring * 2.4;
  const targetDist = baseDist + (reducedMotion ? 0 : bird.boostBlend * 1.5);
  const sdist = stepCriticallyDampedSpring(cam.chaseDist, cam.chaseDistVel, targetDist, 0, 4.8, dt);
  cam.chaseDist = clamp(sdist.value, 4.5, 16);
  cam.chaseDistVel = sdist.velocity;

  // Smoothly decay any entry-transition residual offset to zero with zero snap
  // (gentler glide-in when descending from a high panorama overlook).
  const entryOmega = Math.abs(cam.entryOy) > 55 ? 3.5 : 5.4;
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

  const hasSeparateTerrain = typeof terrainHeight === 'function';
  const baseTerrainFn = terrainHeight ?? surfaceHeight;
  const useCamSmoothRoof = hasSeparateTerrain && !collider;
  const rawCamRoof = useCamSmoothRoof
    ? Math.max(0, surfaceHeight(cam.x, cam.z) - baseTerrainFn(cam.x, cam.z))
    : 0;
  if (useCamSmoothRoof) {
    const camRoofRate = rawCamRoof > cam.smoothCamRoof ? 2.6 : 0.75;
    cam.smoothCamRoof += (rawCamRoof - cam.smoothCamRoof) * (1 - Math.exp(-camRoofRate * dt));
  } else {
    cam.smoothCamRoof = 0;
  }

  // Always compute pure chase slot and pure over-brow first-person slot (side-effect-free),
  // then blend smoothly with an upward over-crown arc!
  const { sx, sy } = metricScaleAtZ(bird.z);
  const chaseTarget = computeBirdChaseSlotTarget(
    bird,
    surfaceHeight,
    cam.camYawDeg,
    cam.camPitchDeg,
    cam.chaseDist,
    terrainHeight,
    collider ? 0 : (flaring || perch > 0.2 ? undefined : cam.smoothCamRoof),
    cam.orbitYawDeg ?? 0,
    cam.orbitPitchDeg ?? 0,
    cam.orbitDistScale ?? 1,
  );

  const fpTarget =
    fpBlend > 0
      ? computeBirdFirstPersonTarget(bird, fpPitchDeg, sx, sy, cam.orbitYawDeg ?? 0, cam.orbitPitchDeg ?? 0)
      : chaseTarget;
  // Gentle upward arc during mid-transition so the camera glides cleanly over the eagle's crown instead of through its skull.
  const modeArcY = fpBlend > 0.001 && fpBlend < 0.999 ? Math.sin(Math.PI * fpBlend) * 1.15 : 0;

  let nextCamX = chaseTarget.posX + (fpTarget.posX - chaseTarget.posX) * fpBlend + cam.entryOx;
  let nextCamY = chaseTarget.posY + (fpTarget.posY - chaseTarget.posY) * fpBlend + modeArcY + cam.entryOy;
  let nextCamZ = chaseTarget.posZ + (fpTarget.posZ - chaseTarget.posZ) * fpBlend + cam.entryOz;

  let nextLookX = chaseTarget.lookX + (fpTarget.lookX - chaseTarget.lookX) * fpBlend + cam.entryLookOx;
  let nextLookY = chaseTarget.lookY + (fpTarget.lookY - chaseTarget.lookY) * fpBlend + cam.entryLookOy;
  let nextLookZ = chaseTarget.lookZ + (fpTarget.lookZ - chaseTarget.lookZ) * fpBlend + cam.entryLookOz;

  // Tactile camera micro-dynamics (strictly 0 under reducedMotion, amplitude hard-bounded <= 0.08 m):
  // downstroke wingbeat heave, high-speed stoop buffet, perch landing settle dip, and wall collision recoil.
  if (reducedMotion) {
    cam.landDip = 0;
    cam.landDipVel = 0;
    cam.bumpRecoil = 0;
    cam.bumpRecoilVel = 0;
    cam.shakeAmount = 0;
  } else {
    shakeTime += dt;
    cam.shakeTime = shakeTime;
    if (bird.justLanded) {
      landDipVel -= 1.65;
    }
    const sDip = stepCriticallyDampedSpring(landDip, landDipVel, 0, 0, 11.5, dt);
    landDip = clamp(sDip.value, -0.06, 0.02);
    landDipVel = sDip.velocity;
    cam.landDip = landDip;
    cam.landDipVel = landDipVel;

    const bump = clamp(bird.collisionBump ?? 0, 0, 1);
    if (bump > 0.05) {
      bumpRecoilVel += bump * 1.65;
    }
    const sRecoil = stepCriticallyDampedSpring(bumpRecoil, bumpRecoilVel, 0, 0, 12.5, dt);
    bumpRecoil = clamp(sRecoil.value, -0.015, 0.055);
    bumpRecoilVel = sRecoil.velocity;
    cam.bumpRecoil = bumpRecoil;
    cam.bumpRecoilVel = bumpRecoilVel;

    const beat = clamp(bird.wingbeatImpulse ?? 0, 0, 1);
    const beatHeaveY = -beat * (0.036 - 0.014 * fpBlend);

    const stoopActive =
      bird.diveTuck > 0.55 && bird.speed > 38
        ? smooth01(bird.diveTuck, 0.55, 0.95) * smooth01(bird.speed, 38, 72)
        : 0;
    const airspeedRush =
      bird.phase !== 'landed' && (bird.speed > 30 || bird.boostBlend > 0.2)
        ? clamp(smooth01(bird.speed, 30, 68) * 0.78 + bird.boostBlend * 0.26, 0, 1) * (1 - perch)
        : 0;
    const rawShake = clamp(bird.cameraShake ?? 0, 0, 1);
    const fpScale = 1 - 0.35 * fpBlend;
    const buffetAmp = Math.max(stoopActive * 0.032, airspeedRush * 0.016, rawShake * 0.026) * fpScale;
    const bufRight = (Math.sin(shakeTime * 37.3) * 0.62 + Math.sin(shakeTime * 61.7 + 1.1) * 0.38) * buffetAmp;
    const bufUp = (Math.cos(shakeTime * 43.1 + 0.4) * 0.58 + Math.sin(shakeTime * 73.9 + 2.3) * 0.42) * buffetAmp;

    let offRight = bufRight;
    let offUp = beatHeaveY + bufUp + landDip * fpScale;
    let offBack = bumpRecoil * fpScale;
    const offMag = Math.hypot(offRight, offUp, offBack);
    if (offMag > 0.08) {
      const s = 0.08 / offMag;
      offRight *= s;
      offUp *= s;
      offBack *= s;
    }

    if (offMag > 1e-6) {
      const headingYaw = wrapAngle360(cam.camYawDeg + wrapAngle180(bird.yawDeg - cam.camYawDeg) * fpBlend) * RAD;
      const sH = Math.sin(headingYaw);
      const cH = Math.cos(headingYaw);
      const microX = (cH * offRight - sH * offBack) / sx;
      const microY = offUp;
      const microZ = (sH * offRight + cH * offBack) / sy;
      nextCamX += microX;
      nextCamY += microY;
      nextCamZ += microZ;
      nextLookX += microX * 0.35;
      nextLookY += microY * 0.35;
      nextLookZ += microZ * 0.35;
    }
    cam.shakeAmount = clamp(Math.max(rawShake, stoopActive * 0.52), 0, 1);
  }

  const chaseMinFloor = 5 - 3.6 * perch;
  const minCamFloor = chaseMinFloor + (0.55 - chaseMinFloor) * fpBlend;
  const camHardFloor =
    collider
      ? baseTerrainFn(nextCamX, nextCamZ)
      : flaring || perch > 0.2 || !hasSeparateTerrain
        ? surfaceHeight(nextCamX, nextCamZ)
        : baseTerrainFn(nextCamX, nextCamZ) + cam.smoothCamRoof * 0.4;
  nextCamY = Math.max(camHardFloor + minCamFloor, nextCamY);

  // Spring-arm 3D building collision: keep camera protected from clipping walls until it actually
  // enters the eagle's own collision envelope (<= EAGLE_COLLISION_RADIUS), even mid-transition to first-person!
  const camRelDistM = Math.hypot((nextCamX - bird.x) * sx, nextCamY - bird.y, (nextCamZ - bird.z) * sy);
  if (collider && camRelDistM > EAGLE_COLLISION_RADIUS) {
    const anchor = { x: bird.x, y: bird.y + 0.5, z: bird.z };
    const minArm = clamp(2.6 / Math.max(2.6, camRelDistM), 0.10, 0.35);
    const armHit = collider.raycastSpringArm(anchor, { x: nextCamX, y: nextCamY, z: nextCamZ }, 0.95);
    const desiredArm = armHit.hit ? clamp(armHit.t - 0.03, minArm, 1) : 1;
    const armRate = desiredArm < (cam.armScale ?? 1) ? 26 : 5.5;
    cam.armScale = (cam.armScale ?? 1) + (desiredArm - (cam.armScale ?? 1)) * (1 - Math.exp(-armRate * dt));
    if (cam.armScale < 0.998) {
      nextCamX = anchor.x + (nextCamX - anchor.x) * cam.armScale;
      nextCamY = anchor.y + (nextCamY - anchor.y) * cam.armScale;
      nextCamZ = anchor.z + (nextCamZ - anchor.z) * cam.armScale;
    }
    const camPos = { x: nextCamX, y: nextCamY, z: nextCamZ };
    collider.resolveSphere(camPos, 1.05, { verticalRadius: 0.9 });
    nextCamX = camPos.x;
    nextCamY = Math.max(baseTerrainFn(camPos.x, camPos.z) + minCamFloor, camPos.y);
    nextCamZ = camPos.z;
  } else {
    cam.armScale = 1;
  }

  cam.x = nextCamX;
  cam.y = nextCamY;
  cam.z = nextCamZ;

  cam.lookX = nextLookX;
  cam.lookY = nextLookY;
  cam.lookZ = nextLookZ;

  cam.vx = (cam.x - prevX) / dt;
  cam.vy = (cam.y - prevY) / dt;
  cam.vz = (cam.z - prevZ) / dt;

  const agl = Math.max(
    0,
    bird.y - (hasSeparateTerrain ? baseTerrainFn(bird.x, bird.z) + (bird.smoothBuildingHeight ?? 0) : surfaceHeight(bird.x, bird.z)),
  );
  const rawFovOffset =
    reducedMotion || bird.phase === 'landed'
      ? 0
      : computeBirdFovOffset({ speed: bird.speed, boostBlend: bird.boostBlend, agl, cloudRush });
  const targetFovOffset = rawFovOffset * (1 - 0.15 * fpBlend);
  const sf = stepCriticallyDampedSpring(cam.fovOffset, cam.fovVel, targetFovOffset, 0, 5.8, dt);
  cam.fovOffset = reducedMotion ? 0 : sf.value;
  cam.fovVel = reducedMotion ? 0 : sf.velocity;

  const barrelRollKick =
    !reducedMotion && bird.rollDir !== 0
      ? bird.rollDir * Math.sin(Math.PI * bird.rollProgress) * 11
      : 0;
  const orbitRollFade = 1 - smooth01(Math.hypot(cam.orbitYawDeg ?? 0, cam.orbitPitchDeg ?? 0), 0, 12);
  if (reducedMotion) {
    cam.rollDeg = 0;
    cam.rollVel = 0;
  } else if (fpBlend > 0.001) {
    const chaseTargetRoll = computeBirdBankRollDeg((birdYawRate * (1 - perch) + barrelRollKick * 4.5) * orbitRollFade, bird.speed);
    const fpTargetRoll = clamp(
      fpTarget.rollDeg + barrelRollKick * 1.9 * (1 - perch),
      -42,
      42,
    );
    const blendedTargetRoll = chaseTargetRoll + (fpTargetRoll - chaseTargetRoll) * fpBlend;
    const rollOmega = 3.6 + (6.8 - 3.6) * fpBlend;
    const sr = stepCriticallyDampedSpring(cam.rollDeg, cam.rollVel, blendedTargetRoll, 0, rollOmega, dt);
    cam.rollDeg = sr.value;
    cam.rollVel = sr.velocity;
  } else {
    const sr = stepBirdBankRoll(
      cam.rollDeg,
      cam.rollVel,
      (birdYawRate * (1 - perch) + barrelRollKick * 4.5) * orbitRollFade,
      bird.speed,
      dt,
      reducedMotion,
    );
    cam.rollDeg = sr.rollDeg;
    cam.rollVel = sr.rollVel;
  }

  return cam;
}
