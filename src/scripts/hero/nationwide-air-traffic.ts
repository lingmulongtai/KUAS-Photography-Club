/**
 * Pure, zero-allocation nationwide airport AI airliner takeoff & landing kinematics.
 *
 * Drives up to 4 concurrent AI airliners per active nationwide hub (`HND`, `NRT`, `CTS`, `SDJ`,
 * `NGO`, `HIJ`, `FUK`, `OKA`) across each airport's surveyed runways with synchronized 120 s
 * cycles guaranteed collision-free on 1-, 2-, and 3/4-runway airports:
 * - Landing cycle: 3.0° ILS final approach -> C1 flare -> touchdown on exact runway deck ->
 *   Hermite braking rollout -> curved rapid-exit onto parallel taxiway -> smooth fade-out.
 * - Takeoff cycle: taxi lineup onto threshold -> C1 full-thrust acceleration roll ->
 *   smooth V_R nose-up rotation -> liftoff & physically banked departure climb into clear airspace.
 * - Smooth airborne player-proximity go-around separation (no lateral sign-flip teleport, no ground pop).
 */

export type NationwideTrafficKind = 'landing' | 'takeoff';

export type NationwideTrafficPhase =
  | 'approach'
  | 'flare'
  | 'rollout'
  | 'taxi-exit'
  | 'lineup'
  | 'takeoff-roll'
  | 'rotate'
  | 'climb';

export interface NationwideRunwayTrack {
  midX: number;
  midZ: number;
  sx: number;
  sy: number;
  uxM: number;
  uzM: number;
  rxM: number;
  rzM: number;
  halfLenM: number;
  deckOffset: number;
  minGround: number;
  /** Clear-airspace departure/approach side (+1 or -1 in runway right-normal frame, opposite terminal/tower). */
  patternSide: 1 | -1;
}

export interface NationwideTrafficSlot {
  readonly id: string;
  readonly kind: NationwideTrafficKind;
  readonly cycleSec: number;
  readonly phaseOffset: number;
  readonly speedMps: number;
  /** Uniform airframe scale relative to 58 m baseline (1.04 = A350/B777 widebody, 0.66 = A320/B737 narrowbody). */
  readonly scale: number;
  /** Unbranded Japanese-inspired tailfin/winglet/nacelle accent RGB. */
  readonly livery: readonly [number, number, number];
}

export interface NationwideTrafficPose {
  alongM: number;
  acrossM: number;
  altM: number;
  wx: number;
  wy: number;
  wz: number;
  yawRad: number;
  pitchRad: number;
  bankRad: number;
  landingLights: number;
  opacity: number;
  onGround: boolean;
  phase: NationwideTrafficPhase;
  scale: number;
}

/**
 * Synchronized 120 s cycles prevent beat-frequency drift forever:
 * - Single-runway hubs (`trackCount === 1`): slots 0 (landing, p=0.14 -> runway occ frac(t/120) in [0.36..0.72])
 *   and 1 (takeoff, p=0.20 -> runway occ frac(t/120) in [0.80..0.22]) alternate cleanly with >= 9.6 s buffer;
 *   slots 2 & 3 stay hidden (`opacity = 0`).
 * - Two-runway hubs (`trackCount === 2`): Runway 0 hosts arrivals (slots 0 & 2, 60 s apart);
 *   Runway 1 hosts departures (slots 1 & 3, 60 s apart).
 * - Multi-runway hubs (`trackCount >= 3`, e.g. Haneda): Runway 0 arrivals (0 & 2), Runway 1 & 2 departures (1 & 3).
 */
export const NATIONWIDE_TRAFFIC_CYCLE_SEC = 120;

export const NATIONWIDE_TRAFFIC_SLOTS: readonly NationwideTrafficSlot[] = [
  {
    id: 'nw-land-wide-0',
    kind: 'landing',
    cycleSec: NATIONWIDE_TRAFFIC_CYCLE_SEC,
    phaseOffset: 0.14,
    speedMps: 72,
    scale: 1.04,
    livery: [0.06, 0.24, 0.62], // Deep Ocean Blue
  },
  {
    id: 'nw-takeoff-wide-1',
    kind: 'takeoff',
    cycleSec: NATIONWIDE_TRAFFIC_CYCLE_SEC,
    phaseOffset: 0.20,
    speedMps: 82,
    scale: 0.96,
    livery: [0.76, 0.10, 0.14], // Crimson Tail
  },
  {
    id: 'nw-land-narrow-2',
    kind: 'landing',
    cycleSec: NATIONWIDE_TRAFFIC_CYCLE_SEC,
    phaseOffset: 0.64,
    speedMps: 68,
    scale: 0.68,
    livery: [0.08, 0.52, 0.58], // Triton Teal
  },
  {
    id: 'nw-takeoff-narrow-3',
    kind: 'takeoff',
    cycleSec: NATIONWIDE_TRAFFIC_CYCLE_SEC,
    phaseOffset: 0.70,
    speedMps: 76,
    scale: 0.66,
    livery: [0.16, 0.44, 0.78], // Sky Azure
  },
] as const;

export const NATIONWIDE_TRAFFIC_COUNT = NATIONWIDE_TRAFFIC_SLOTS.length;

/**
 * Resolve which runway index a traffic slot uses (or `-1` if inactive on a single-runway airport).
 * Guarantees zero runway collisions across 1-, 2-, and 3/4-runway layouts.
 */
export function resolveSlotRunwayIndex(slotIndex: number, trackCount: number): number {
  if (trackCount <= 0) return -1;
  if (trackCount === 1) {
    // Only 1 arrival + 1 departure alternate safely on a single runway
    return slotIndex === 0 || slotIndex === 1 ? 0 : -1;
  }
  if (trackCount === 2) {
    // Dedicated arrival runway (0) for slots 0 & 2; dedicated departure runway (1) for slots 1 & 3
    return slotIndex % 2 === 0 ? 0 : 1;
  }
  // 3+ runways (e.g. Haneda): 0 = arrival Rwy 34L, 1 = departure Rwy 34R, 2 = arrival Rwy 34L (60 s stagger), 3 = departure Rwy 05
  if (slotIndex === 0 || slotIndex === 2) return 0;
  if (slotIndex === 1) return 1;
  return Math.min(2, trackCount - 1);
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function smootherstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function wrapSignedPi(a: number): number {
  let v = a;
  while (v > Math.PI) v -= Math.PI * 2;
  while (v < -Math.PI) v += Math.PI * 2;
  return v;
}

interface RawPointScratch {
  alongM: number;
  acrossM: number;
  altM: number;
  pitchBonus: number;
  landingLights: number;
  opacity: number;
  onGround: boolean;
  phase: NationwideTrafficPhase;
}

const ptNow: RawPointScratch = {
  alongM: 0,
  acrossM: 0,
  altM: 0,
  pitchBonus: 0,
  landingLights: 1,
  opacity: 1,
  onGround: false,
  phase: 'approach',
};
const ptAhead: RawPointScratch = { ...ptNow };
const ptBehind: RawPointScratch = { ...ptNow };
const ptAhead2: RawPointScratch = { ...ptNow };
const ptBehind2: RawPointScratch = { ...ptNow };

function evalRawRunwayPoint(
  kind: NationwideTrafficKind,
  pClamped: number,
  cycleSec: number,
  speedMps: number,
  runwayLenM: number,
  taxiSide: 1 | -1,
  patternSide: 1 | -1,
  out: RawPointScratch,
): void {
  const p = clamp01(pClamped);
  const safeLen = Math.max(1600, runwayLenM);

  if (kind === 'landing') {
    const pTouch = 0.56;
    const pExit = 0.84;
    const tApp = pTouch * cycleSec;
    const tRoll = (pExit - pTouch) * cycleSec;
    const tTaxi = (1 - pExit) * cycleSec;
    const vApp = speedMps;
    const vTaxi = 12;
    const touchAlong = Math.min(340, safeLen * 0.16);
    const approachDist = vApp * tApp;
    const rawRollDist = 0.5 * (vApp + vTaxi) * tRoll;
    const maxRollDist = Math.max(640, safeLen - touchAlong - 240);
    const rollDist = Math.min(rawRollDist, maxRollDist);
    const stopAlong = touchAlong + rollDist;

    if (p < pTouch) {
      const u = p / pTouch;
      const distToTouch = approachDist * (1 - u);
      const flare = smoothstep(380, 0, distToTouch);
      const align = 1 - smootherstep(0.0, 0.25, u);
      out.alongM = touchAlong - distToTouch;
      out.acrossM = patternSide * align * align * 220;
      // 3.0 deg glideslope (tan 3° = 0.05241) with C1 flare over final 380 m
      out.altM = distToTouch * 0.05241 * (1 - 0.36 * flare * flare);
      out.pitchBonus = 0.058 + 0.062 * flare;
      out.landingLights = 1.0;
      out.opacity = smoothstep(0.0, 0.05, p);
      out.onGround = false;
      out.phase = flare > 0.12 ? 'flare' : 'approach';
      return;
    }

    if (p < pExit) {
      const u = (p - pTouch) / (pExit - pTouch);
      const m0 = vApp * tRoll;
      const m1 = vTaxi * tRoll;
      const u2 = u * u;
      const u3 = u2 * u;
      const s = (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * rollDist + (u3 - u2) * m1;
      out.alongM = touchAlong + s;
      out.acrossM = 0;
      out.altM = 0;
      out.pitchBonus = 0.092 * (1 - smootherstep(0.0, 0.22, u));
      out.landingLights = 1 - smoothstep(0.4, 0.85, u);
      out.opacity = 1.0;
      out.onGround = true;
      out.phase = 'rollout';
      return;
    }

    const u = (p - pExit) / (1 - pExit);
    const taxiS = vTaxi * tTaxi * u;
    const curve = smootherstep(0.0, 1.0, u);
    out.alongM = stopAlong + taxiS * (1 - 0.28 * curve);
    out.acrossM = taxiSide * 118 * curve * curve;
    out.altM = 0;
    out.pitchBonus = 0;
    out.landingLights = 0.22;
    out.opacity = 1 - smoothstep(0.66, 1.0, u);
    out.onGround = true;
    out.phase = 'taxi-exit';
    return;
  }

  // Takeoff cycle: taxi lineup -> C1 acceleration roll -> V_R rotation -> positive-rate climb & banked turn
  const pRoll = 0.12;
  const pLift = 0.38;
  const tLine = pRoll * cycleSec;
  const tRun = (pLift - pRoll) * cycleSec;
  const tClimb = (1 - pLift) * cycleSec;
  const vTaxi = 12;
  const vRotate = speedMps;
  const vClimbEnd = speedMps * 1.28;
  const lineStart = 70;
  const lineDist = vTaxi * tLine;
  const rollStart = lineStart + lineDist;
  const runDist = Math.min(0.5 * (vTaxi + vRotate) * tRun, Math.max(760, safeLen * 0.72 - rollStart));
  const liftoffAlong = rollStart + runDist;

  if (p < pRoll) {
    const u = p / pRoll;
    const align = 1 - smootherstep(0.0, 1.0, u);
    out.alongM = lineStart + lineDist * u;
    out.acrossM = taxiSide * 92 * align * align;
    out.altM = 0;
    out.pitchBonus = 0;
    out.landingLights = 0.72;
    out.opacity = smoothstep(0.0, 0.045, p);
    out.onGround = true;
    out.phase = 'lineup';
    return;
  }

  if (p < pLift) {
    const u = (p - pRoll) / (pLift - pRoll);
    const m0 = vTaxi * tRun;
    const m1 = vRotate * tRun;
    const u2 = u * u;
    const u3 = u2 * u;
    const s = (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * runDist + (u3 - u2) * m1;
    const rot = smootherstep(0.82, 1.0, u);
    out.alongM = rollStart + s;
    out.acrossM = 0;
    out.altM = 0;
    out.pitchBonus = 0.195 * rot;
    out.landingLights = 1.0;
    out.opacity = 1.0;
    out.onGround = true;
    out.phase = rot > 0.05 ? 'rotate' : 'takeoff-roll';
    return;
  }

  const u = (p - pLift) / (1 - pLift);
  const distHoriz = vRotate * tClimb * u + 0.5 * (vClimbEnd - vRotate) * tClimb * u * u;
  const turnCurve = smootherstep(0.14, 0.88, u);
  const turnAngle = patternSide * 0.62 * turnCurve;
  const climbRate = smoothstep(0.0, 0.14, u);
  out.alongM = liftoffAlong + distHoriz * Math.cos(turnAngle * 0.55);
  out.acrossM = patternSide * 1950 * turnCurve * turnCurve;
  out.altM = 980 * Math.pow(u, 1.32) * (0.45 + 0.55 * climbRate);
  out.pitchBonus = 0.195 * (1 - smoothstep(0.0, 0.22, u)) + 0.042 * smoothstep(0.0, 0.22, u);
  out.landingLights = 1 - smoothstep(0.42, 0.82, u);
  out.opacity = 1 - smoothstep(0.86, 1.0, u);
  out.onGround = false;
  out.phase = 'climb';
}

export function createNationwideTrafficPose(): NationwideTrafficPose {
  return {
    alongM: 0,
    acrossM: 0,
    altM: 0,
    wx: 0,
    wy: 0,
    wz: 0,
    yawRad: 0,
    pitchRad: 0,
    bankRad: 0,
    landingLights: 1,
    opacity: 1,
    onGround: false,
    phase: 'approach',
    scale: 1,
  };
}

/**
 * Evaluate full 3D runway takeoff/landing pose in world coordinates into `out` (zero allocations).
 * `deckYOrSampler` accepts either a scalar deck elevation or a live `(wx, wz) => deckY` sampler
 * so inland sloped runways (e.g. Hiroshima / Narita) keep tires glued to the draped asphalt.
 */
export function evalNationwideTrafficPose(
  track: NationwideRunwayTrack,
  slot: NationwideTrafficSlot,
  tSec: number,
  deckYOrSampler: number | ((wx: number, wz: number) => number),
  originSx: number,
  originSy: number,
  playerPos: { x: number; y: number; z: number } | null | undefined,
  out: NationwideTrafficPose,
): NationwideTrafficPose {
  const safeT = Number.isFinite(tSec) ? tSec : 0;
  const safeCycle = Math.max(20, slot.cycleSec);
  const p = (((safeT / safeCycle + slot.phaseOffset) % 1) + 1) % 1;
  const dp = 0.002;
  const p0 = Math.max(0, p - dp);
  const p1 = Math.min(1, p + dp);
  const runLen = track.halfLenM * 2;
  const taxiSide: 1 | -1 = track.patternSide === 1 ? -1 : 1;

  evalRawRunwayPoint(slot.kind, p, safeCycle, slot.speedMps, runLen, taxiSide, track.patternSide, ptNow);
  evalRawRunwayPoint(slot.kind, p1, safeCycle, slot.speedMps, runLen, taxiSide, track.patternSide, ptAhead);
  evalRawRunwayPoint(slot.kind, p0, safeCycle, slot.speedMps, runLen, taxiSide, track.patternSide, ptBehind);

  const alongFromMid = ptNow.alongM - track.halfLenM;
  let wx = track.midX + (track.uxM * alongFromMid + track.rxM * ptNow.acrossM) / track.sx;
  let wz = track.midZ + (track.uzM * alongFromMid + track.rzM * ptNow.acrossM) / track.sy;

  let deckY: number;
  if (typeof deckYOrSampler === 'function') {
    const clampedAlong = Math.max(-track.halfLenM, Math.min(track.halfLenM, alongFromMid));
    const sxPt = track.midX + (track.uxM * clampedAlong) / track.sx;
    const szPt = track.midZ + (track.uzM * clampedAlong) / track.sy;
    deckY = deckYOrSampler(sxPt, szPt);
  } else {
    deckY = deckYOrSampler;
  }
  let wy = deckY + ptNow.altM;

  const dAlong = ptAhead.alongM - ptBehind.alongM;
  const dAcross = ptAhead.acrossM - ptBehind.acrossM;
  const dAlt = ptAhead.altM - ptBehind.altM;
  const vxM = track.uxM * dAlong + track.rxM * dAcross;
  const vzM = track.uzM * dAlong + track.rzM * dAcross;
  const horizLen = Math.hypot(vxM, vzM) || 1;
  const yawRad = Math.atan2(vxM, -vzM);

  const flightPathPitch = ptNow.onGround ? 0 : Math.atan2(dAlt, horizLen);
  let pitchRad = Math.max(-0.18, Math.min(0.26, flightPathPitch + ptNow.pitchBonus));

  // Physical coordinated-turn bank angle: bank = atan(yawRate * vHoriz / g), scale-invariant in `dp`
  let bankRad = 0;
  if (!ptNow.onGround) {
    const p2Ahead = Math.min(1, p + dp * 2);
    const p2Behind = Math.max(0, p - dp * 2);
    evalRawRunwayPoint(slot.kind, p2Ahead, safeCycle, slot.speedMps, runLen, taxiSide, track.patternSide, ptAhead2);
    evalRawRunwayPoint(slot.kind, p2Behind, safeCycle, slot.speedMps, runLen, taxiSide, track.patternSide, ptBehind2);

    const v1x = track.uxM * (ptAhead2.alongM - ptNow.alongM) + track.rxM * (ptAhead2.acrossM - ptNow.acrossM);
    const v1z = track.uzM * (ptAhead2.alongM - ptNow.alongM) + track.rzM * (ptAhead2.acrossM - ptNow.acrossM);
    const v0x = track.uxM * (ptNow.alongM - ptBehind2.alongM) + track.rxM * (ptNow.acrossM - ptBehind2.acrossM);
    const v0z = track.uzM * (ptNow.alongM - ptBehind2.alongM) + track.rzM * (ptNow.acrossM - ptBehind2.acrossM);
    if (Math.hypot(v1x, v1z) > 1e-2 && Math.hypot(v0x, v0z) > 1e-2) {
      const yaw1 = Math.atan2(v1x, -v1z);
      const yaw0 = Math.atan2(v0x, -v0z);
      const dtYawSec = Math.max(0.05, (p1 - p0) * safeCycle);
      const yawRate = wrapSignedPi(yaw1 - yaw0) / dtYawSec;
      const vHorizMps = horizLen / dtYawSec;
      // Coordinated airliner turn bank (1.45x visual cue for crisp readability at medium distance, capped at ±24 deg)
      bankRad = Math.max(-0.42, Math.min(0.42, Math.atan((yawRate * vHorizMps) / 9.81) * 1.45));
    }
  }

  // Smooth airborne go-around separation whenever player approaches closely (never teleports laterally or lifts parked/rolling jets)
  if (playerPos && !ptNow.onGround) {
    const pdxM = (wx - playerPos.x) * originSx;
    const pdzM = (wz - playerPos.z) * originSy;
    const pHoriz = Math.hypot(pdxM, pdzM);
    const pVert = Math.abs(wy - playerPos.y);
    if (pHoriz < 800 && pVert < 240) {
      const avoid = (1 - pHoriz / 800) * (1 - pVert / 240);
      const smoothAvoid = avoid * avoid * (3 - 2 * avoid);
      wy += smoothAvoid * 185;
      // Taper lateral push smoothly to 0 directly overhead so passing right over an AI jet never sign-flips laterally
      const latBlend = smoothstep(0, 80, pHoriz);
      if (latBlend > 1e-3 && pHoriz > 1e-3) {
        const pushX = pdxM / pHoriz;
        const pushZ = pdzM / pHoriz;
        wx += (pushX * smoothAvoid * latBlend * 240) / track.sx;
        wz += (pushZ * smoothAvoid * latBlend * 240) / track.sy;
      }
      pitchRad = Math.max(pitchRad, smoothAvoid * 0.16);
    }
  }

  out.alongM = ptNow.alongM;
  out.acrossM = ptNow.acrossM;
  out.altM = wy - deckY;
  out.wx = wx;
  out.wy = wy;
  out.wz = wz;
  out.yawRad = yawRad;
  out.pitchRad = pitchRad;
  out.bankRad = bankRad;
  out.landingLights = ptNow.landingLights;
  out.opacity = ptNow.opacity;
  out.onGround = ptNow.onGround;
  out.phase = ptNow.phase;
  out.scale = slot.scale;
  return out;
}
