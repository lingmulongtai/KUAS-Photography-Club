import {
  type AirlinerCameraMode,
  type AirlinerFlightState,
  type AirlinerPhase,
  type AirlinerQuat,
  type FlapsSetting,
  type TouchdownReport,
  quatFromYawPitchBank,
} from './airliner-flight.ts';

export const AIRLINER_REPLAY_MAX_SEC = 30;
export const AIRLINER_REPLAY_HZ = 30;
export const AIRLINER_REPLAY_SPEEDS: readonly number[] = [0.25, 0.5, 1];

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const wrapAngle360 = (deg: number) => ((deg % 360) + 360) % 360;
const wrapAngle180 = (deg: number) => ((((deg + 180) % 360) + 360) % 360) - 180;

function slerpQuat(
  ax: number, ay: number, az: number, aw: number,
  bx: number, by: number, bz: number, bw: number,
  t: number,
): AirlinerQuat {
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  let rx: number;
  let ry: number;
  let rz: number;
  let rw: number;
  if (dot > 0.9995) {
    rx = lerp(ax, bx, t);
    ry = lerp(ay, by, t);
    rz = lerp(az, bz, t);
    rw = lerp(aw, bw, t);
  } else {
    const theta0 = Math.acos(clamp(dot, -1, 1));
    const theta = theta0 * t;
    const sinTheta = Math.sin(theta);
    const sinTheta0 = Math.sin(theta0);
    const s0 = Math.cos(theta) - (dot * sinTheta) / sinTheta0;
    const s1 = sinTheta / sinTheta0;
    rx = ax * s0 + bx * s1;
    ry = ay * s0 + by * s1;
    rz = az * s0 + bz * s1;
    rw = aw * s0 + bw * s1;
  }
  const len = Math.hypot(rx, ry, rz, rw) || 1;
  return [rx / len, ry / len, rz / len, rw / len];
}

export interface AirlinerReplayFrame {
  t: number;
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  yawDeg: number;
  pitchDeg: number;
  bankDeg: number;
  speed: number;
  vx: number;
  vy: number;
  vz: number;
  phase: AirlinerPhase;
  throttle: number;
  engineN1: number;
  flaps: FlapsSetting;
  flapsDeploy: number;
  gearDown: boolean;
  gearDeploy: number;
  spoilers: number;
  reverser: number;
  aileron: number;
  elevator: number;
  rudder: number;
  wheelAgl: number;
  verticalSpeedMps: number;
  activeRunwayId: string | null;
  runwayRemainingM: number;
  gLoad: number;
  aoaDeg: number;
  machNumber: number;
  wingFlex: number;
  gearSquat: number;
  fanPhase: number;
  noseGearDown: boolean;
  rolloutRumble: number;
  justTouchedDown: boolean;
  justNoseTouchedDown: boolean;
  touchdown: TouchdownReport | null;
}

export interface AirlinerReplayRange {
  count: number;
  startTime: number;
  endTime: number;
  durationSec: number;
  latestTouchdownTime: number | null;
}

export interface AirlinerReplaySampleResult {
  timeSec: number;
  crossedTouchdown: boolean;
  crossedNoseTouchdown: boolean;
  touchdown: TouchdownReport | null;
}

export interface AirlinerReplayHudState {
  active: boolean;
  paused: boolean;
  speedMult: number;
  currentSec: number;
  durationSec: number;
  touchdownOffsetSec: number | null;
  canReplay: boolean;
  canRetry30s: boolean;
}

function makeEmptyFrame(): AirlinerReplayFrame {
  return {
    t: 0,
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    yawDeg: 0,
    pitchDeg: 0,
    bankDeg: 0,
    speed: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    phase: 'flying',
    throttle: 0.5,
    engineN1: 0.5,
    flaps: 0,
    flapsDeploy: 0,
    gearDown: false,
    gearDeploy: 0,
    spoilers: 0,
    reverser: 0,
    aileron: 0,
    elevator: 0,
    rudder: 0,
    wheelAgl: 0,
    verticalSpeedMps: 0,
    activeRunwayId: null,
    runwayRemainingM: 0,
    gLoad: 1,
    aoaDeg: 2,
    machNumber: 0.3,
    wingFlex: 1,
    gearSquat: 0,
    fanPhase: 0,
    noseGearDown: false,
    rolloutRumble: 0,
    justTouchedDown: false,
    justNoseTouchedDown: false,
    touchdown: null,
  };
}

function writeStateToFrame(dst: AirlinerReplayFrame, s: AirlinerFlightState, t: number): void {
  const q = s.quat && s.quat.length === 4 ? s.quat : quatFromYawPitchBank(s.yawDeg, s.pitchDeg, s.bankDeg);
  dst.t = t;
  dst.x = s.x;
  dst.y = s.y;
  dst.z = s.z;
  dst.qx = q[0];
  dst.qy = q[1];
  dst.qz = q[2];
  dst.qw = q[3];
  dst.yawDeg = s.yawDeg;
  dst.pitchDeg = s.pitchDeg;
  dst.bankDeg = s.bankDeg;
  dst.speed = s.speed;
  dst.vx = s.vx;
  dst.vy = s.vy;
  dst.vz = s.vz;
  dst.phase = s.phase;
  dst.throttle = s.throttle;
  dst.engineN1 = s.engineN1;
  dst.flaps = s.flaps;
  dst.flapsDeploy = s.flapsDeploy;
  dst.gearDown = s.gearDown;
  dst.gearDeploy = s.gearDeploy;
  dst.spoilers = s.spoilers;
  dst.reverser = s.reverser;
  dst.aileron = s.aileron;
  dst.elevator = s.elevator;
  dst.rudder = s.rudder;
  dst.wheelAgl = s.wheelAgl;
  dst.verticalSpeedMps = s.verticalSpeedMps;
  dst.activeRunwayId = s.activeRunwayId;
  dst.runwayRemainingM = s.runwayRemainingM;
  dst.gLoad = s.gLoad ?? 1;
  dst.aoaDeg = s.aoaDeg ?? 2;
  dst.machNumber = s.machNumber ?? 0.3;
  dst.wingFlex = s.wingFlex ?? 1;
  dst.gearSquat = s.gearSquat;
  dst.fanPhase = s.fanPhase;
  dst.noseGearDown = Boolean(s.noseGearDown);
  dst.rolloutRumble = s.rolloutRumble ?? 0;
  dst.justTouchedDown = Boolean(s.justTouchedDown);
  dst.justNoseTouchedDown = Boolean(s.justNoseTouchedDown);
  dst.touchdown = s.touchdown ? { ...s.touchdown } : null;
}

export interface AirlinerReplayRecorder {
  clear(): void;
  record(state: AirlinerFlightState, dtSec: number): void;
  getRange(): AirlinerReplayRange;
  sampleAt(timeSec: number, out: AirlinerFlightState, prevTimeSec?: number): AirlinerReplaySampleResult;
  buildRetryState(
    secondsBack: number,
    template: { cameraMode: AirlinerCameraMode; assistEnabled: boolean; cruiseWarp?: boolean },
  ): AirlinerFlightState | null;
}

/**
 * Fixed-capacity, zero-GC circular ring buffer recording up to `maxDurationSec` (default 30 s) of
 * Boeing 787-8 flight telemetry at `sampleHz` (default 30 Hz) for instant slow-motion landing replays,
 * Pro Viewfinder photo capture, and "Retry 30s ago" approach resets.
 */
export function createAirlinerReplayRecorder(
  maxDurationSec = AIRLINER_REPLAY_MAX_SEC,
  sampleHz = AIRLINER_REPLAY_HZ,
): AirlinerReplayRecorder {
  const safeMaxSec = Math.max(5, maxDurationSec);
  const safeHz = Math.max(10, Math.min(60, sampleHz));
  const sampleInterval = 1 / safeHz;
  const capacity = Math.ceil(safeMaxSec * safeHz) + 48; // extra headroom for exact touchdown event frames
  const ring: AirlinerReplayFrame[] = Array.from({ length: capacity }, makeEmptyFrame);

  let head = 0; // index of oldest entry
  let count = 0;
  let clockSec = 0;
  let sampleAccum = 0;

  const at = (logicalIndex: number): AirlinerReplayFrame => ring[(head + logicalIndex) % capacity];

  const pruneWindow = () => {
    while (count > 2 && at(count - 1).t - at(0).t > safeMaxSec + sampleInterval) {
      head = (head + 1) % capacity;
      count--;
    }
  };

  const pushFrame = (state: AirlinerFlightState, t: number) => {
    let idx: number;
    if (count < capacity) {
      idx = (head + count) % capacity;
      count++;
    } else {
      idx = head;
      head = (head + 1) % capacity;
    }
    writeStateToFrame(ring[idx], state, t);
    pruneWindow();
  };

  const getRange = (): AirlinerReplayRange => {
    if (count === 0) {
      return { count: 0, startTime: 0, endTime: 0, durationSec: 0, latestTouchdownTime: null };
    }
    const startTime = at(0).t;
    const endTime = at(count - 1).t;
    let latestTouchdownTime: number | null = null;
    for (let i = count - 1; i >= 0; i--) {
      if (at(i).justTouchedDown) {
        latestTouchdownTime = at(i).t;
        break;
      }
    }
    return {
      count,
      startTime,
      endTime,
      durationSec: Math.max(0, endTime - startTime),
      latestTouchdownTime,
    };
  };

  const findBracket = (timeSec: number): [AirlinerReplayFrame, AirlinerReplayFrame, number] => {
    if (count <= 1) {
      const f = at(0);
      return [f, f, 0];
    }
    const first = at(0);
    if (timeSec <= first.t) return [first, first, 0];
    const last = at(count - 1);
    if (timeSec >= last.t) return [last, last, 0];

    let lo = 0;
    let hi = count - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (at(mid).t <= timeSec) lo = mid;
      else hi = mid;
    }
    const a = at(lo);
    const b = at(hi);
    const span = Math.max(1e-6, b.t - a.t);
    return [a, b, clamp((timeSec - a.t) / span, 0, 1)];
  };

  return {
    clear() {
      head = 0;
      count = 0;
      clockSec = 0;
      sampleAccum = 0;
    },

    record(state, dtSec) {
      const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.25) : 0;
      if (dt <= 0 && count > 0) return;
      clockSec += dt;
      sampleAccum += dt;
      const isEvent = Boolean(state.justTouchedDown || state.justNoseTouchedDown);
      if (count === 0 || isEvent || sampleAccum >= sampleInterval) {
        sampleAccum = isEvent ? 0 : sampleAccum % sampleInterval;
        pushFrame(state, clockSec);
      }
    },

    getRange,

    sampleAt(timeSec, out, prevTimeSec) {
      if (count === 0) {
        return { timeSec: 0, crossedTouchdown: false, crossedNoseTouchdown: false, touchdown: null };
      }
      const range = getRange();
      const clampedT = clamp(timeSec, range.startTime, range.endTime);
      const [a, b, u] = findBracket(clampedT);

      out.x = lerp(a.x, b.x, u);
      out.y = lerp(a.y, b.y, u);
      out.z = lerp(a.z, b.z, u);
      out.quat = slerpQuat(a.qx, a.qy, a.qz, a.qw, b.qx, b.qy, b.qz, b.qw, u);
      out.yawDeg = wrapAngle360(a.yawDeg + wrapAngle180(b.yawDeg - a.yawDeg) * u);
      out.pitchDeg = lerp(a.pitchDeg, b.pitchDeg, u);
      out.bankDeg = wrapAngle180(a.bankDeg + wrapAngle180(b.bankDeg - a.bankDeg) * u);
      out.speed = lerp(a.speed, b.speed, u);
      out.vx = lerp(a.vx, b.vx, u);
      out.vy = lerp(a.vy, b.vy, u);
      out.vz = lerp(a.vz, b.vz, u);
      const srcDiscrete = u >= 0.5 ? b : a;
      out.phase = srcDiscrete.phase;
      out.throttle = lerp(a.throttle, b.throttle, u);
      out.engineN1 = lerp(a.engineN1, b.engineN1, u);
      out.flaps = srcDiscrete.flaps;
      out.flapsDeploy = lerp(a.flapsDeploy, b.flapsDeploy, u);
      out.gearDown = srcDiscrete.gearDown;
      out.gearDeploy = lerp(a.gearDeploy, b.gearDeploy, u);
      out.spoilers = lerp(a.spoilers, b.spoilers, u);
      out.reverser = lerp(a.reverser, b.reverser, u);
      out.aileron = lerp(a.aileron, b.aileron, u);
      out.elevator = lerp(a.elevator, b.elevator, u);
      out.rudder = lerp(a.rudder, b.rudder, u);
      out.wheelAgl = lerp(a.wheelAgl, b.wheelAgl, u);
      out.verticalSpeedMps = lerp(a.verticalSpeedMps, b.verticalSpeedMps, u);
      out.activeRunwayId = srcDiscrete.activeRunwayId;
      out.runwayRemainingM = lerp(a.runwayRemainingM, b.runwayRemainingM, u);
      out.gLoad = lerp(a.gLoad, b.gLoad, u);
      out.aoaDeg = lerp(a.aoaDeg, b.aoaDeg, u);
      out.machNumber = lerp(a.machNumber, b.machNumber, u);
      out.wingFlex = lerp(a.wingFlex, b.wingFlex, u);
      out.gearSquat = lerp(a.gearSquat, b.gearSquat, u);
      const fanDelta = (((b.fanPhase - a.fanPhase) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      out.fanPhase = (a.fanPhase + fanDelta * u) % (Math.PI * 2);
      out.noseGearDown = srcDiscrete.noseGearDown;
      out.rolloutRumble = lerp(a.rolloutRumble, b.rolloutRumble, u);
      out.touchdown = srcDiscrete.touchdown;
      out.stallWarning = false;
      out.gearWarning = false;
      out.gpwsCalloutM = null;
      out.cameraShake = 0;
      out.collisionBump = 0;

      let crossedTouchdown = false;
      let crossedNoseTouchdown = false;
      let crossedReport: TouchdownReport | null = srcDiscrete.touchdown;
      if (typeof prevTimeSec === 'number' && Number.isFinite(prevTimeSec) && clampedT > prevTimeSec) {
        for (let i = 0; i < count; i++) {
          const f = at(i);
          if (f.t > clampedT) break;
          if (f.t > prevTimeSec) {
            if (f.justTouchedDown) {
              crossedTouchdown = true;
              crossedReport = f.touchdown;
            }
            if (f.justNoseTouchedDown) {
              crossedNoseTouchdown = true;
            }
          }
        }
      }
      out.justTouchedDown = crossedTouchdown;
      out.justNoseTouchedDown = crossedNoseTouchdown;

      return {
        timeSec: clampedT,
        crossedTouchdown,
        crossedNoseTouchdown,
        touchdown: crossedReport,
      };
    },

    buildRetryState(secondsBack, template) {
      if (count < 2) return null;
      const range = getRange();
      const safeBack = clamp(Number.isFinite(secondsBack) ? secondsBack : safeMaxSec, 2, safeMaxSec);
      const targetT = Math.max(range.startTime, range.endTime - safeBack);
      const [a, b, u] = findBracket(targetT);
      const src = u >= 0.5 ? b : a;
      const q = slerpQuat(a.qx, a.qy, a.qz, a.qw, b.qx, b.qy, b.qz, b.qw, u);
      const speed = Math.max(src.phase === 'flying' ? 58 : 0, lerp(a.speed, b.speed, u));
      const vx = lerp(a.vx, b.vx, u);
      const vy = lerp(a.vy, b.vy, u);
      const vz = lerp(a.vz, b.vz, u);
      const yawDeg = wrapAngle360(a.yawDeg + wrapAngle180(b.yawDeg - a.yawDeg) * u);
      const pitchDeg = lerp(a.pitchDeg, b.pitchDeg, u);
      const bankDeg = wrapAngle180(a.bankDeg + wrapAngle180(b.bankDeg - a.bankDeg) * u);
      const fpPitch = speed > 5 ? Math.asin(clamp(vy / speed, -1, 1)) / RAD : pitchDeg;

      // Trim any frames newer than targetT so subsequent live recording stays chronological
      while (count > 1 && at(count - 1).t > targetT + 1e-4) {
        count--;
      }
      clockSec = at(count - 1).t;
      sampleAccum = 0;

      return {
        x: lerp(a.x, b.x, u),
        y: lerp(a.y, b.y, u),
        z: lerp(a.z, b.z, u),
        quat: q,
        yawDeg,
        pitchDeg,
        bankDeg,
        speed,
        vx,
        vy,
        vz,
        phase: src.phase === 'stopped' ? 'rollout' : src.phase,
        throttle: lerp(a.throttle, b.throttle, u),
        engineN1: lerp(a.engineN1, b.engineN1, u),
        flaps: src.flaps,
        flapsDeploy: lerp(a.flapsDeploy, b.flapsDeploy, u),
        gearDown: src.gearDown,
        gearDeploy: lerp(a.gearDeploy, b.gearDeploy, u),
        spoilers: lerp(a.spoilers, b.spoilers, u),
        reverser: lerp(a.reverser, b.reverser, u),
        aileron: 0,
        elevator: 0,
        rudder: 0,
        stallWarning: false,
        gearWarning: false,
        wheelAgl: lerp(a.wheelAgl, b.wheelAgl, u),
        verticalSpeedMps: vy,
        activeRunwayId: src.activeRunwayId,
        touchdown: null,
        justTouchedDown: false,
        gearSquat: lerp(a.gearSquat, b.gearSquat, u),
        fanPhase: src.fanPhase,
        cameraMode: template.cameraMode,
        assistEnabled: template.assistEnabled,
        runwayRemainingM: lerp(a.runwayRemainingM, b.runwayRemainingM, u),
        cruiseWarp: Boolean(template.cruiseWarp),
        gLoad: lerp(a.gLoad, b.gLoad, u),
        aoaDeg: lerp(a.aoaDeg, b.aoaDeg, u),
        machNumber: lerp(a.machNumber, b.machNumber, u),
        wingFlex: lerp(a.wingFlex, b.wingFlex, u),
        wingFlexVel: 0,
        gearSquatVel: 0,
        noseGearDown: src.noseGearDown,
        justNoseTouchedDown: false,
        cameraShake: 0,
        rolloutRumble: lerp(a.rolloutRumble, b.rolloutRumble, u),
        gpwsCalloutM: null,
        controlSmoothX: 0,
        controlSmoothY: 0,
        rollRateDeg: 0,
        pitchRateDeg: 0,
        yawRateDeg: 0,
        sideslipDeg: 0,
        sideslipVelDeg: 0,
        flightPathPitchDeg: fpPitch,
        flightPathYawDeg: yawDeg,
        turbulencePhase: 0,
      };
    },
  };
}
