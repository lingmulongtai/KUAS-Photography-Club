import type { AirlinerCameraMode, AirlinerPhase, FlapsSetting, TouchdownGrade } from './airliner-flight';
import type { EagleFlightPhase } from './bird-flight';
import { SOUND_STORAGE_KEY, parseSoundMode, type SoundMode } from './sound-prefs.ts';

export { SOUND_STORAGE_KEY, parseSoundMode, type SoundMode };

/** Downstroke phase angle (rad) where an eagle wingbeat sound fires cleanly on each power stroke. */
export const WINGBEAT_TRIGGER_RAD = 1.25;

/** Hard ceiling on simultaneous one-shot voices (flight/UI SFX reserve 4 slots). */
export const MAX_ONE_SHOT_VOICES = 14;
const RESERVED_SFX_VOICES = 4;

const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth01 = (x: number, edge0: number, edge1: number) => {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};

export function soundModeGain(mode: SoundMode): number {
  if (mode === 'off') return 0;
  if (mode === 'soft') return 0.24;
  return 0.52;
}

/**
 * Detect whether the eagle's wrapped wingbeat phase [0, 2π) crossed the power downstroke angle
 * while flapping strongly enough to produce an audible feather whoosh.
 */
export function detectWingbeatCrossing(prevPhase: number, nextPhase: number, flapAmp: number): boolean {
  if (!Number.isFinite(prevPhase) || !Number.isFinite(nextPhase) || flapAmp < 0.12) return false;
  const twoPi = Math.PI * 2;
  const a = ((prevPhase % twoPi) + twoPi) % twoPi;
  const b = ((nextPhase % twoPi) + twoPi) % twoPi;
  const delta = (b - a + twoPi) % twoPi;
  // Ignore tiny backward settling motion when wings stop flapping
  if (delta <= 1e-4 || delta > Math.PI * 1.35) return false;
  const distToTrigger = (WINGBEAT_TRIGGER_RAD - a + twoPi) % twoPi;
  return distToTrigger > 0 && distToTrigger <= delta;
}

export interface EagleAudioInput {
  active: boolean;
  phase: EagleFlightPhase;
  speed: number;
  vy: number;
  bankDeg: number;
  boostBlend: number;
  diveTuck: number;
  spreadBrake: number;
  thermalLift: number;
  cloudVeil: number;
  /** Optional instantaneous load factor in Gs (1.0 = level flight; >1.5 = pull-up wind/feather strain). */
  gLoad?: number;
}

export interface EagleAudioParams {
  windGain: number;
  windFreq: number;
  diveGain: number;
  diveFreq: number;
  diveQ: number;
  thermalGain: number;
  thermalFreq: number;
  pan: number;
}

export function computeEagleAudioParams(input: EagleAudioInput, out?: EagleAudioParams): EagleAudioParams {
  if (!input.active) {
    if (out) {
      out.windGain = 0;
      out.windFreq = 280;
      out.diveGain = 0;
      out.diveFreq = 800;
      out.diveQ = 2.4;
      out.thermalGain = 0;
      out.thermalFreq = 0;
      out.pan = 0;
      return out;
    }
    return {
      windGain: 0,
      windFreq: 280,
      diveGain: 0,
      diveFreq: 800,
      diveQ: 2.4,
      thermalGain: 0,
      thermalFreq: 0,
      pan: 0,
    };
  }
  const landed = input.phase === 'landed';
  const speedNorm = smooth01(input.speed, 6, 72);
  const boost = clamp(input.boostBlend, 0, 1);
  const dive = clamp(Math.max(input.diveTuck, smooth01(-input.vy, 2.5, 20)), 0, 1);
  const climb = smooth01(input.vy, 2, 16);
  const brake = clamp(input.spreadBrake, 0, 1);
  const cloud = clamp(input.cloudVeil, 0, 1);
  const gLoad = input.gLoad !== undefined ? clamp(input.gLoad, 0, 8) : 1;
  // Aerodynamic wind/feather strain during hard stoop pull-ups (gLoad > 1.5 G)
  const gStrain = landed || gLoad <= 1.5 ? 0 : smooth01(gLoad, 1.5, 4.2);

  const windGain = landed
    ? 0.012
    : clamp(
        0.032 + speedNorm * 0.21 + boost * 0.085 + brake * 0.045 + cloud * 0.055 + gStrain * (0.045 + speedNorm * 0.03),
        0,
        0.38,
      );
  const windFreq = landed
    ? 220
    : clamp(
        250 + speedNorm * 820 + boost * 310 + dive * 420 - climb * 85 + brake * 140 + gStrain * 210,
        180,
        2150,
      );

  const diveGain = landed
    ? 0
    : clamp(dive * (0.04 + speedNorm * 0.14) + boost * 0.035 + gStrain * (0.03 + speedNorm * 0.045), 0, 0.22);
  const diveFreq = clamp(680 + speedNorm * 720 + dive * 560 + boost * 220 + gStrain * 180, 520, 2250);
  // Lower Q widens the dive bandpass filter during hard pull-ups for broad aerodynamic wing rush
  const diveQ = landed ? 2.4 : clamp(lerp(2.4, 1.35, gStrain), 1.35, 2.4);

  // Airy high-mid rising updraft shimmer when the Golden Eagle catches mountain thermals
  const lift = clamp(input.thermalLift, 0, 3);
  const thermalNorm = landed ? 0 : smooth01(lift, 0.15, 2.2);
  const thermalGain = thermalNorm > 0 ? clamp(thermalNorm * 0.052, 0, 0.055) : 0;
  const thermalFreq = thermalNorm > 0 ? clamp(760 + thermalNorm * 680 + climb * 220, 680, 1780) : 0;

  const pan = landed ? 0 : clamp(input.bankDeg / 45, -1, 1) * 0.28;
  if (out) {
    out.windGain = windGain;
    out.windFreq = windFreq;
    out.diveGain = diveGain;
    out.diveFreq = diveFreq;
    out.diveQ = diveQ;
    out.thermalGain = thermalGain;
    out.thermalFreq = thermalFreq;
    out.pan = pan;
    return out;
  }
  return { windGain, windFreq, diveGain, diveFreq, diveQ, thermalGain, thermalFreq, pan };
}

export interface AirlinerAudioInput {
  active: boolean;
  phase: AirlinerPhase;
  speed: number;
  engineN1: number;
  bankDeg: number;
  spoilers: number;
  reverser: number;
  cameraMode: AirlinerCameraMode;
  cloudVeil: number;
  /** Optional landing-gear extension blend (0 = retracted, 1 = fully deployed). */
  gearDeploy?: number;
  /** Optional normal G-load (1.0 = level flight; high pull-up/inverted G drives wing-buffet roar). */
  gLoad?: number;
  /** Optional true metric distance from camera/observer to aircraft (m) for external flyby/spotter attenuation. */
  observerDistM?: number;
  /** Optional observer radial velocity (m/s, < 0 approaching -> Doppler up, > 0 receding -> Doppler down). */
  radialVelMps?: number;
  /** Optional rear exhaust-cone alignment in [0, 1] (0 = nose/intake, 1 = directly in rear jet wash). */
  exhaustCone?: number;
  /** Optional runway rollout rumble in [0, 1] driving concrete expansion-joint thump cadence. */
  rolloutRumble?: number;
  /** Optional replay playback speed multiplier (0 = paused, 0.25..1 = slow-mo/normal; omit for live 1.0). */
  replaySpeed?: number;
  /** Optional live atmospheric wind turbulence severity in [0, 1] modulating airframe wind shear. */
  windTurbulence?: number;
}

export interface AirlinerAudioParams {
  humFreq: number;
  humGain: number;
  humCutoff: number;
  whineFreq: number;
  whineGain: number;
  subJetFreq: number;
  subJetGain: number;
  jetFreq: number;
  jetGain: number;
  crackleFreq: number;
  crackleGain: number;
  airGain: number;
  airFreq: number;
  hissGain: number;
  hissFreq: number;
  brakeGain: number;
  brakeFreq: number;
  brakeQ: number;
  cabinPackGain: number;
  cabinPackFreq: number;
  runwayJointGain: number;
  runwayJointIntervalSec: number;
  pan: number;
}

export function computeAirlinerAudioParams(input: AirlinerAudioInput, out?: AirlinerAudioParams): AirlinerAudioParams {
  if (!input.active) {
    if (out) {
      out.humFreq = 52;
      out.humGain = 0;
      out.humCutoff = 180;
      out.whineFreq = 860;
      out.whineGain = 0;
      out.subJetFreq = 80;
      out.subJetGain = 0;
      out.jetFreq = 195;
      out.jetGain = 0;
      out.crackleFreq = 620;
      out.crackleGain = 0;
      out.airGain = 0;
      out.airFreq = 280;
      out.hissGain = 0;
      out.hissFreq = 1650;
      out.brakeGain = 0;
      out.brakeFreq = 360;
      out.brakeQ = 1.3;
      out.cabinPackGain = 0;
      out.cabinPackFreq = 680;
      out.runwayJointGain = 0;
      out.runwayJointIntervalSec = 0;
      out.pan = 0;
      return out;
    }
    return {
      humFreq: 52,
      humGain: 0,
      humCutoff: 180,
      whineFreq: 860,
      whineGain: 0,
      subJetFreq: 80,
      subJetGain: 0,
      jetFreq: 195,
      jetGain: 0,
      crackleFreq: 620,
      crackleGain: 0,
      airGain: 0,
      airFreq: 280,
      hissGain: 0,
      hissFreq: 1650,
      brakeGain: 0,
      brakeFreq: 360,
      brakeQ: 1.3,
      cabinPackGain: 0,
      cabinPackFreq: 680,
      runwayJointGain: 0,
      runwayJointIntervalSec: 0,
      pan: 0,
    };
  }
  const n1 = clamp(input.engineN1, 0, 1);
  const speedNorm = smooth01(input.speed, 12, 180);
  const cockpit = input.cameraMode === 'cockpit';
  const wing = input.cameraMode === 'wing';
  const external = input.cameraMode === 'flyby' || input.cameraMode === 'spotter';
  const stopped = input.phase === 'stopped';
  const onGroundMoving = (input.phase === 'rollout' || input.phase === 'takeoff') && input.speed > 4;
  const reverser = clamp(input.reverser, 0, 1);
  const spoilers = clamp(input.spoilers, 0, 1);
  const cloud = clamp(input.cloudVeil, 0, 1);
  const gearDeploy = input.gearDeploy !== undefined ? clamp(input.gearDeploy, 0, 1) : 0;
  const gLoad = input.gLoad !== undefined && Number.isFinite(input.gLoad) ? input.gLoad : 1.0;

  // Replay slow-motion / pause scaling (live flight defaults to 1.0)
  const replaySpd =
    input.replaySpeed !== undefined && Number.isFinite(input.replaySpeed)
      ? clamp(input.replaySpeed, 0, 2)
      : 1;
  const replayPaused = replaySpd < 0.02;
  const replayGainScale = replayPaused ? 0.04 : 0.72 + 0.28 * Math.min(1, replaySpd);
  const replayPitchScale = replayPaused ? 0.72 : 0.64 + 0.36 * Math.min(1, replaySpd);

  // Spatial acoustic observer physics for external flyby/spotter (plus rear exhaust-cone lobe in chase)
  const obsDistM =
    input.observerDistM !== undefined && Number.isFinite(input.observerDistM)
      ? Math.max(0, input.observerDistM)
      : external
        ? 140
        : 68;
  const radialVel =
    external && input.radialVelMps !== undefined && Number.isFinite(input.radialVelMps)
      ? clamp(input.radialVelMps, -160, 160)
      : 0;
  // Physical acoustic Doppler factor: c / (c + v_radial), approaching (<0) pitches up, receding (>0) drops
  const doppler = external ? clamp(343 / (343 + radialVel), 0.72, 1.32) : 1.0;
  const pitchMult = doppler * replayPitchScale;

  const exhaustCone =
    input.exhaustCone !== undefined && Number.isFinite(input.exhaustCone)
      ? clamp(input.exhaustCone, 0, 1)
      : cockpit
        ? 0.22
        : wing
          ? 0.42
          : external
            ? 0.55
            : 0.88;
  const intakeLobe = 1 - exhaustCone;

  // Distance attenuation & atmospheric high-frequency air absorption for external spotter/flyby observer
  const distAtten = external ? clamp(82 / (82 + Math.max(0, obsDistM - 42)), 0.12, 1.18) : 1.0;
  const airAbsorb = external ? clamp(1 - smooth01(obsDistM, 85, 880) * 0.68, 0.28, 1.0) : 1.0;
  const gainScale = distAtten * replayGainScale;

  // Aerodynamic wing/airframe buffet during high-G pull-ups or negative-G pushovers in flight
  const gBuffet =
    input.phase === 'flying'
      ? smooth01(Math.abs(gLoad - 1.0), 0.35, 2.2) * smooth01(input.speed, 45, 130)
      : 0;

  // Aerodynamic wheel-well cavity wind rumble when landing gear is extended in flight
  const gearCavity =
    input.phase === 'flying' && gearDeploy > 0.3
      ? smooth01(gearDeploy, 0.3, 1.0) * smooth01(input.speed, 28, 125)
      : 0;

  // 1. Boeing 787-8 GEnx-1B wide-chord fan blade-passage buzzsaw:
  //    Signature warm resonant growl beside the nacelle in `wing` window view, damped in `cockpit`,
  //    and Doppler-shifted on external `flyby`/`spotter` passes.
  const humFreq = clamp((48 + n1 * 72 + speedNorm * 14 + reverser * 14) * pitchMult, 34, 210);
  const buzzsawCurve = Math.pow(n1, 1.55);
  const humBase = stopped ? 0.012 : 0.016 + buzzsawCurve * 0.072 + reverser * 0.022;
  const humViewScale = cockpit ? 0.72 : wing ? 1.18 : external ? 0.82 + intakeLobe * 0.25 : 1.0;
  const humGain = clamp(humBase * humViewScale * gainScale, 0, 0.135);
  const humCutoffBase =
    (165 + Math.pow(n1, 1.35) * 440 + speedNorm * 120 + reverser * 240) *
    (cockpit ? 0.66 : wing ? 0.84 : 1.0);
  const humCutoff = clamp(humCutoffBase * doppler * airAbsorb, 110, 1250);

  // 2. Narrow-band high-bypass intake / compressor spool whine (pronounced on approaching flyby/spotter & wing window)
  const whineFreq = clamp((860 + n1 * 1380 + speedNorm * 140) * pitchMult, 580, 3400);
  const whineViewScale = cockpit ? 0.62 : wing ? 1.12 : external ? 0.65 + intakeLobe * 1.15 : 1.0;
  const whineGain = clamp((stopped ? 0.004 : 0.0045 + n1 * 0.0135) * whineViewScale * gainScale * airAbsorb, 0, 0.028);

  // 3. Primary acoustic signature: deep chest-filling sub-bass turbofan exhaust wash (24 dB/oct LP)
  const subExhaustBoost = external ? 0.55 + exhaustCone * 0.85 : wing ? 0.88 : 0.85 + exhaustCone * 0.18;
  const subJetBase = stopped ? 0.036 + n1 * 0.032 : 0.056 + n1 * 0.198 + reverser * 0.068;
  const subJetGain = clamp(subJetBase * (cockpit ? 0.76 : subExhaustBoost) * gainScale, 0, 0.34);
  const subJetFreq = clamp(
    (72 + n1 * 96 + reverser * 34) * (cockpit ? 0.84 : wing ? 0.90 : 1.0) * Math.min(1.12, doppler),
    55,
    240,
  );

  // 4. Mid-band high-bypass core / shear-layer jet roar (swells dramatically in the 45° rear exhaust cone!)
  const jetExhaustBoost = external ? 0.42 + exhaustCone * 1.05 : wing ? 0.84 : 0.78 + exhaustCone * 0.26;
  const jetBase = stopped ? 0.014 + n1 * 0.018 : 0.022 + n1 * 0.118 + reverser * 0.055;
  const jetGain = clamp(jetBase * (cockpit ? 0.68 : jetExhaustBoost) * gainScale * (0.45 + 0.55 * airAbsorb), 0, 0.22);
  const jetFreq = clamp((195 + (n1 * 430 + reverser * 135) * (cockpit ? 0.72 : wing ? 0.82 : 1.0)) * pitchMult * airAbsorb, 140, 960);

  // 5. High-thrust jet exhaust shear-layer crackle (distinctive roaring "rip" behind the engines on takeoff/flyby/reverser)
  const crackleThrust = Math.pow(n1, 1.8) + reverser * 0.48;
  const crackleViewScale = cockpit ? 0.12 : wing ? 0.34 : external ? 0.22 + exhaustCone * 1.15 : 0.48 + exhaustCone * 0.52;
  const crackleGain = stopped
    ? 0
    : clamp(crackleThrust * 0.068 * crackleViewScale * gainScale * airAbsorb, 0, 0.115);
  const crackleFreq = clamp((540 + n1 * 560 + reverser * 240) * pitchMult * airAbsorb, 320, 1650);

  // 6. Fuselage boundary-layer slipstream + cloud immersion + high-G wing buffet + weather wind shear
  const windTurb = input.windTurbulence !== undefined && Number.isFinite(input.windTurbulence)
    ? clamp(input.windTurbulence, 0, 1)
    : 0;
  const airViewScale = cockpit ? 0.56 : wing ? 0.68 : external ? 0.62 * airAbsorb : 1.0;
  const airGain = stopped
    ? 0
    : clamp(
        (0.016 + Math.pow(speedNorm, 1.25) * 0.148 + cloud * 0.048 + gearCavity * 0.024 + gBuffet * 0.068 + windTurb * 0.028 * speedNorm) *
          airViewScale *
          gainScale,
        0,
        0.25,
      );
  const airFreq = clamp(
    (260 + speedNorm * 820 - gearCavity * 80 - gBuffet * 95 + windTurb * 90) * (cockpit ? 0.74 : wing ? 0.80 : 1.0) * doppler * airAbsorb,
    160,
    1460,
  );

  // 7. High-speed windshield & leading-edge aerodynamic hiss
  const hissGain = stopped
    ? 0
    : clamp(
        (Math.pow(speedNorm, 1.75) * (cockpit ? 0.044 : wing ? 0.032 : external ? 0.020 * airAbsorb : 0.028) + cloud * 0.014 + windTurb * 0.012 * speedNorm) *
          gainScale,
        0,
        0.066,
      );
  const hissFreq = clamp((1650 + speedNorm * 1650 * (cockpit ? 0.88 : 1.0)) * doppler * airAbsorb, 1100, 3800);

  // 8b. Boeing 787 flight-deck avionics cooling & electric ECS air-conditioning pack hush (cockpit & wing cabin only, 0 oscillators)
  const cabinPackGain =
    cockpit
      ? clamp(0.022 * replayGainScale, 0, 0.032)
      : wing
        ? clamp(0.017 * replayGainScale, 0, 0.026)
        : 0;
  const cabinPackFreq = cockpit ? 690 : 560;

  // 8. Turbulent reverse-thrust cascade roar + speedbrake buffet + gear cavity + high-G shudder
  const brakeSpeed = smooth01(input.speed, 10, 85);
  const revRoar = reverser > 0.2 ? smooth01(reverser, 0.2, 1.0) : 0;
  const surfaceBrakeGain = (spoilers * 0.095 + reverser * 0.155) * brakeSpeed;
  const gearCavityGain = gearCavity * 0.048 * (cockpit ? 0.74 : wing ? 0.82 : 1.0);
  const gBuffetRumble = gBuffet * 0.055 * (cockpit ? 0.85 : 1.0);
  const brakeGain = stopped ? 0 : clamp((surfaceBrakeGain + gearCavityGain + gBuffetRumble) * gainScale, 0, 0.26);
  const brakeRawFreq =
    360 + brakeSpeed * (spoilers * 185 + revRoar * 680) + revRoar * 255 + gearCavity * 55 - gBuffet * 70;
  const brakeFreq = clamp((360 + (brakeRawFreq - 360) * (cockpit ? 0.78 : 1.0)) * doppler * airAbsorb, 240, 1520);
  const brakeQ = clamp(1.3 + revRoar * 0.55 + gearCavity * 0.25, 1.2, 2.0);

  // 9. Concrete runway slab expansion-joint thump cadence (~15 m slab spacing during takeoff roll & rollout)
  const rumbleAmt =
    input.rolloutRumble !== undefined && Number.isFinite(input.rolloutRumble)
      ? clamp(input.rolloutRumble, 0, 1)
      : onGroundMoving
        ? smooth01(input.speed, 4, 72) * 0.45
        : 0;
  const runwayJointGain =
    onGroundMoving && !replayPaused
      ? clamp((0.028 + rumbleAmt * 0.055) * (cockpit || wing ? 1.15 : external ? 0.35 : 0.72) * gainScale, 0, 0.095)
      : 0;
  const runwayJointIntervalSec =
    runwayJointGain > 0 ? clamp(15 / Math.max(5, input.speed * Math.max(0.25, replaySpd)), 0.14, 1.4) : 0;

  const pan = stopped ? 0 : clamp(input.bankDeg / 35, -1, 1) * 0.22;
  if (out) {
    out.humFreq = humFreq;
    out.humGain = humGain;
    out.humCutoff = humCutoff;
    out.whineFreq = whineFreq;
    out.whineGain = whineGain;
    out.subJetFreq = subJetFreq;
    out.subJetGain = subJetGain;
    out.jetFreq = jetFreq;
    out.jetGain = jetGain;
    out.crackleFreq = crackleFreq;
    out.crackleGain = crackleGain;
    out.airGain = airGain;
    out.airFreq = airFreq;
    out.hissGain = hissGain;
    out.hissFreq = hissFreq;
    out.brakeGain = brakeGain;
    out.brakeFreq = brakeFreq;
    out.brakeQ = brakeQ;
    out.cabinPackGain = cabinPackGain;
    out.cabinPackFreq = cabinPackFreq;
    out.runwayJointGain = runwayJointGain;
    out.runwayJointIntervalSec = runwayJointIntervalSec;
    out.pan = pan;
    return out;
  }
  return {
    humFreq,
    humGain,
    humCutoff,
    whineFreq,
    whineGain,
    subJetFreq,
    subJetGain,
    jetFreq,
    jetGain,
    crackleFreq,
    crackleGain,
    airGain,
    airFreq,
    hissGain,
    hissFreq,
    brakeGain,
    brakeFreq,
    brakeQ,
    cabinPackGain,
    cabinPackFreq,
    runwayJointGain,
    runwayJointIntervalSec,
    pan,
  };
}

export type TrainAudioKind = 'shinkansen' | 'commuter' | 'randen';

export interface HeroAudioSeasons {
  spring: number;
  summer: number;
  autumn: number;
  winter: number;
  /** Optional May/late-spring fresh-green foliage & birdsong blend (0..1, default 0). */
  freshGreen?: number;
}

const DEFAULT_KYOTO_LAT_DEG = 35.01;
const DEFAULT_KYOTO_GROUND_Y = 50;
const _seasonAdjScratch: HeroAudioSeasons = { spring: 0, summer: 0, autumn: 0, winter: 0 };

/**
 * Pure latitude + elevation seasonal adjustment matching `nationwide-ground.ts`:
 * - Kyoto (`~35.0°N`, lowland) is the exact identity baseline.
 * - Okinawa (`<= 28.5°N`) suppresses Kyoto winter snow-hush (shifting winter into warm coastal spring)
 *   and strengthens summer cicadas.
 * - Hokkaido (`>= 41.5°N`) amplifies crisp winter wind/hush and keeps cooler alpine air.
 * - High peaks (`groundY > 2000 m`, e.g. Mt. Fuji 3,776 m) suppress lowland summer cicadas and shift
 *   cleanly toward crisp alpine winter air.
 *
 * Pass an optional pre-allocated `out` struct for zero-GC per-frame updates.
 */
export function adjustSeasonsForLocation(
  seasons: HeroAudioSeasons,
  latDeg = DEFAULT_KYOTO_LAT_DEG,
  groundY = DEFAULT_KYOTO_GROUND_Y,
  out?: HeroAudioSeasons,
): HeroAudioSeasons {
  const rawSpring = clamp(seasons.spring, 0, 1);
  const rawSummer = clamp(seasons.summer, 0, 1);
  const rawAutumn = clamp(seasons.autumn, 0, 1);
  const rawWinter = clamp(seasons.winter, 0, 1);
  const hasFreshGreen = seasons.freshGreen !== undefined;
  const rawFreshGreen = hasFreshGreen ? clamp(seasons.freshGreen!, 0, 1) : 0;
  const lat = Number.isFinite(latDeg) ? clamp(latDeg, 20, 50) : DEFAULT_KYOTO_LAT_DEG;
  const elev = Number.isFinite(groundY) ? Math.max(0, groundY) : DEFAULT_KYOTO_GROUND_Y;

  const subtropical = 1 - smooth01(lat, 28.5, 33.0);
  const latWinterFactor = smooth01(lat, 28.5, 33.5);
  const latAutumnScale = smooth01(lat, 27.5, 33.5);
  const boreal = smooth01(lat, 37.5, 42.5);
  const highPeak = smooth01(elev, 1800, 2600);

  let winter = clamp(rawWinter * latWinterFactor * (1 + 0.35 * boreal) + rawAutumn * 0.18 * boreal, 0, 1);
  let autumn = clamp(rawAutumn * latAutumnScale * (1 - 0.12 * boreal), 0, 1);
  let summer = clamp(rawSummer * (1 + 0.25 * subtropical) * (1 - 0.32 * boreal), 0, 1);
  let spring = clamp(rawSpring + rawWinter * 0.65 * subtropical + rawAutumn * (1 - latAutumnScale) * 0.45, 0, 1);
  let freshGreen = rawFreshGreen;

  if (highPeak > 0) {
    const lowScale = 1 - highPeak;
    spring *= lowScale;
    summer *= lowScale;
    autumn *= lowScale;
    freshGreen *= lowScale;
    winter = clamp(Math.max(winter, highPeak * 0.85), 0, 1);
  }

  if (out) {
    out.spring = spring;
    out.summer = summer;
    out.autumn = autumn;
    out.winter = winter;
    if (hasFreshGreen) {
      out.freshGreen = freshGreen;
    } else if (out.freshGreen !== undefined) {
      out.freshGreen = 0;
    }
    return out;
  }
  return hasFreshGreen ? { spring, summer, autumn, winter, freshGreen } : { spring, summer, autumn, winter };
}

export interface HeroAudioCarPass {
  strength: number;
  pan: number;
  speedMps: number;
  isBus: boolean;
}

export interface HeroAudioTrain {
  presence: number;
  distM: number;
  speedMps: number;
  pan: number;
  kind: TrainAudioKind;
  elevated: boolean;
  radialVel: number;
}

export interface HeroAudioCrossing {
  active: boolean;
  intensity: number;
  distM: number;
  pan: number;
  isTram: boolean;
}

export interface AmbientAudioInput {
  aglM: number;
  nightFactor: number;
  rainIntensity: number;
  snowIntensity: number;
  urbanFactor: number;
  flying: boolean;
  vehicle: 'eagle' | 'airliner';
  forestFactor?: number;
  mountainFactor?: number;
  waterFactor?: number;
  oceanFactor?: number;
  coastSurfFactor?: number;
  lakeFactor?: number;
  alpineWindFactor?: number;
  airportFactor?: number;
  groundY?: number;
  latDeg?: number;
  airlinerCockpit?: boolean;
  roadProximity?: number;
  winterFactor?: number;
  freshGreenFactor?: number;
}

export interface AmbientAudioParams {
  cityGain: number;
  cityCutoff: number;
  breezeGain: number;
  breezeFreq: number;
  rainGain: number;
  rainFreq: number;
  natureFactor: number;
  nightCricketFactor: number;
  waterGain?: number;
  winterHush?: number;
  surfSwellGain?: number;
  surfSwellFreq?: number;
  surfFoamGain?: number;
  surfFoamFreq?: number;
  lakeShimmerGain?: number;
  lakeShimmerFreq?: number;
  alpineWindGain?: number;
  alpineWindFreq?: number;
  alpineWindQ?: number;
  airportHumGain?: number;
  airportHumCutoff?: number;
  airportJetWeight?: number;
}

export function computeAmbientAudioParams(input: AmbientAudioInput, out?: AmbientAudioParams): AmbientAudioParams {
  const agl = Math.max(0, Number.isFinite(input.aglM) ? input.aglM : 120);
  const night = clamp(input.nightFactor, 0, 1);
  const rain = clamp(input.rainIntensity, 0, 1);
  const rawSnow = clamp(input.snowIntensity, 0, 1);
  const urban = clamp(input.urbanFactor, 0, 1);
  const forest = clamp(input.forestFactor ?? 0, 0, 1);
  const mountain = clamp(input.mountainFactor ?? 0, 0, 1);
  const water = clamp(input.waterFactor ?? 0, 0, 1);
  const ocean = clamp(input.oceanFactor ?? 0, 0, 1);
  const coastSurf = clamp(input.coastSurfFactor ?? 0, 0, 1);
  const lake = clamp(input.lakeFactor ?? 0, 0, 1);
  const alpine = clamp(input.alpineWindFactor ?? 0, 0, 1);
  const airport = clamp(input.airportFactor ?? 0, 0, 1);
  const road = clamp(input.roadProximity ?? 0, 0, 1);
  const lat = Number.isFinite(input.latDeg) ? clamp(input.latDeg!, 20, 50) : DEFAULT_KYOTO_LAT_DEG;
  const elev = Number.isFinite(input.groundY) ? Math.max(0, input.groundY!) : DEFAULT_KYOTO_GROUND_Y;

  const subtropical = 1 - smooth01(lat, 28.5, 33.0);
  const latWinterFactor = smooth01(lat, 28.5, 33.5);
  const boreal = smooth01(lat, 37.5, 42.5);
  const highPeak = smooth01(elev, 1800, 2600);

  const snow = clamp(rawSnow * latWinterFactor, 0, 1);
  const winter = clamp((input.winterFactor ?? 0) * latWinterFactor, 0, 1);
  const freshGreen = clamp((input.freshGreenFactor ?? 0) * (1 - highPeak), 0, 1);

  const lowCityAlt = 1 - smooth01(agl, 90, 420);
  const highSkyAlt = smooth01(agl, 110, 480);
  const flightDuck = input.flying ? (input.vehicle === 'airliner' ? 0.32 : 0.52) : 1.0;
  const winterHush = clamp(winter * (0.65 + snow * 0.35 + boreal * 0.18), 0, 1);
  const snowHush = (1 - snow * 0.42) * (1 - winterHush * 0.28);

  // Cozy low-altitude city hum that gently dissolves as you climb into the open sky or out onto natural coasts/peaks
  const naturalSilence = (1 - alpine * 0.85) * (1 - coastSurf * 0.45 * (1 - urban));
  const cityGain = clamp(
    (0.028 + 0.082 * urban + 0.024 * road) *
      lowCityAlt *
      (1 - night * 0.34) *
      snowHush *
      flightDuck *
      naturalSilence,
    0,
    0.12,
  );
  const cityCutoff = clamp(
    (240 + urban * 130 + road * 40 - night * 55 - forest * 25) * (1 - snow * 0.32) * (1 - winterHush * 0.18),
    115,
    420,
  );

  // Soft open-sky breeze when perched at high overlooks (Shogunzuka / Hiei) or exploring aloft
  const breezeDuck = input.flying ? 0.25 : 1.0;
  const waterGain = clamp(water * 0.048 * lowCityAlt * (1 - snow * 0.35) * flightDuck, 0, 0.055);
  const subtropicalBreeze = subtropical * (0.008 + coastSurf * 0.010);
  const borealBreeze = boreal * (0.006 + winter * 0.010);
  const freshGreenBreeze = freshGreen * 0.008 * (1 - urban * 0.45);
  const breezeGain = clamp(
    (0.018 + highSkyAlt * 0.058 + mountain * 0.024 + rain * 0.025 + subtropicalBreeze + borealBreeze + freshGreenBreeze) *
      snowHush *
      breezeDuck +
      waterGain * 0.45,
    0,
    0.095,
  );
  const breezeFreq = clamp(
    320 +
      highSkyAlt * 340 +
      mountain * 85 +
      water * 140 +
      rain * 160 +
      subtropical * 45 +
      boreal * 35 +
      freshGreen * 25 -
      snow * 90,
    220,
    820,
  );

  // Dedicated coastal ocean surf / swell + breaking foam wash (zero CPU when coastSurfFactor < 0.01)
  const surfAlt = 1 - smooth01(agl, 50, 380);
  const surfDuck = input.flying ? (input.vehicle === 'airliner' ? 0.24 : 0.58) : 1.0;
  const surfActive = coastSurf >= 0.01;
  const surfWarmth = 1 + 0.12 * subtropical;
  const surfSwellGain = surfActive
    ? clamp((coastSurf * 0.088 + ocean * coastSurf * 0.015) * surfAlt * surfDuck * surfWarmth, 0, 0.11)
    : 0;
  const surfSwellFreq = clamp(180 + coastSurf * 120 + rain * 60 + subtropical * 25, 150, 360);
  const surfFoamGain = surfActive
    ? clamp(coastSurf * 0.044 * surfAlt * surfDuck * (1 - snow * 0.35) * surfWarmth, 0, 0.058)
    : 0;
  const surfFoamFreq = clamp(1020 + coastSurf * 420 + rain * 220 + subtropical * 90, 880, 1750);

  // Calm rippling water shimmer for inland lakes (Lake Kawaguchi, Lake Biwa)
  const lakeAlt = 1 - smooth01(agl, 40, 260);
  const lakeShimmerGain =
    lake >= 0.01 ? clamp(lake * 0.036 * lakeAlt * (1 - snow * 0.4) * (1 - winterHush * 0.3) * flightDuck, 0, 0.042) : 0;
  const lakeShimmerFreq = clamp(720 + lake * 260 + rain * 200 - winterHush * 140, 560, 1280);

  // High-altitude hollow band-pass alpine ridge wind (Mt. Fuji & Japanese Alps)
  const alpineAlt = 1 - smooth01(agl, 450, 2200);
  const alpineDuck = input.flying ? (input.vehicle === 'airliner' ? 0.25 : 0.65) : 1.0;
  const alpineWindGain =
    alpine >= 0.01
      ? clamp(alpine * (0.072 + rain * 0.02 + snow * 0.018) * alpineAlt * alpineDuck * (1 + 0.18 * boreal), 0, 0.12)
      : 0;
  const alpineWindFreq = clamp(360 + alpine * 210 + boreal * 45 + (1 - alpineAlt) * 80, 320, 680);
  const alpineWindQ = clamp(2.15 + alpine * 1.25, 2.0, 3.6);

  // Airport apron / distant turbine ambience (attenuated cleanly inside airliner cockpit)
  const isAirliner = input.flying && input.vehicle === 'airliner';
  const airportDuck = isAirliner
    ? input.airlinerCockpit
      ? 0.15
      : 0.32
    : input.flying
      ? 0.62
      : 1.0;
  const airportHumGain =
    airport >= 0.01 ? clamp(airport * 0.058 * (1 - night * 0.28) * airportDuck, 0, 0.068) : 0;
  const airportHumCutoff = clamp(185 + airport * 135 - night * 30, 150, 340);
  const airportJetWeight =
    airport >= 0.15 && !isAirliner ? clamp(airport * (1 - night * 0.45) * (input.flying ? 0.55 : 1.0), 0, 1) : 0;

  const rainGain = clamp(rain * 0.19 * (isAirliner ? 0.55 : 1.0), 0, 0.21);
  const rainFreq = clamp(1200 + rain * 950, 900, 2400);

  // Gentle nature/night life cues when calm, below alpine treeline, and near the ground
  const calmAlt = 1 - smooth01(agl, 60, 280);
  const noAirliner = !isAirliner;
  const lowElevLife = 1 - highPeak;
  const birdWinterScale = 1 - winter * 0.85;
  const insectWinterGate = winter >= 0.5 ? 0 : 1 - winter * 2;
  const natureFactor =
    noAirliner && rain < 0.15 && snow < 0.2 ? calmAlt * (1 - night * 0.85) * birdWinterScale * lowElevLife : 0;
  const nightCricketFactor =
    noAirliner && rain < 0.12 && snow < 0.12
      ? calmAlt * smooth01(night, 0.4, 0.85) * insectWinterGate * lowElevLife
      : 0;

  if (out) {
    out.cityGain = cityGain;
    out.cityCutoff = cityCutoff;
    out.breezeGain = breezeGain;
    out.breezeFreq = breezeFreq;
    out.rainGain = rainGain;
    out.rainFreq = rainFreq;
    out.natureFactor = natureFactor;
    out.nightCricketFactor = nightCricketFactor;
    out.waterGain = waterGain;
    out.winterHush = winterHush;
    out.surfSwellGain = surfSwellGain;
    out.surfSwellFreq = surfSwellFreq;
    out.surfFoamGain = surfFoamGain;
    out.surfFoamFreq = surfFoamFreq;
    out.lakeShimmerGain = lakeShimmerGain;
    out.lakeShimmerFreq = lakeShimmerFreq;
    out.alpineWindGain = alpineWindGain;
    out.alpineWindFreq = alpineWindFreq;
    out.alpineWindQ = alpineWindQ;
    out.airportHumGain = airportHumGain;
    out.airportHumCutoff = airportHumCutoff;
    out.airportJetWeight = airportJetWeight;
    return out;
  }

  return {
    cityGain,
    cityCutoff,
    breezeGain,
    breezeFreq,
    rainGain,
    rainFreq,
    natureFactor,
    nightCricketFactor,
    waterGain,
    winterHush,
    surfSwellGain,
    surfSwellFreq,
    surfFoamGain,
    surfFoamFreq,
    lakeShimmerGain,
    lakeShimmerFreq,
    alpineWindGain,
    alpineWindFreq,
    alpineWindQ,
    airportHumGain,
    airportHumCutoff,
    airportJetWeight,
  };
}

export interface TrainAudioInput {
  presence: number;
  distM: number;
  speedMps: number;
  pan: number;
  kind: TrainAudioKind;
  elevated: boolean;
  /** Line-of-sight radial velocity d(dist)/dt in m/s (negative = approaching, positive = receding). */
  radialVel: number;
  flying?: boolean;
  vehicle?: 'eagle' | 'airliner';
}

export interface TrainAudioParams {
  rumbleGain: number;
  rumbleCutoff: number;
  rumbleQ: number;
  aeroGain: number;
  aeroFreq: number;
  motorGain: number;
  motorFreq: number;
  clackGain: number;
  clackIntervalSec: number;
  pan: number;
}

function writeTrainAudioParams(
  out: TrainAudioParams | undefined,
  rumbleGain: number,
  rumbleCutoff: number,
  rumbleQ: number,
  aeroGain: number,
  aeroFreq: number,
  motorGain: number,
  motorFreq: number,
  clackGain: number,
  clackIntervalSec: number,
  pan: number,
): TrainAudioParams {
  if (out) {
    out.rumbleGain = rumbleGain;
    out.rumbleCutoff = rumbleCutoff;
    out.rumbleQ = rumbleQ;
    out.aeroGain = aeroGain;
    out.aeroFreq = aeroFreq;
    out.motorGain = motorGain;
    out.motorFreq = motorFreq;
    out.clackGain = clackGain;
    out.clackIntervalSec = clackIntervalSec;
    out.pan = pan;
    return out;
  }
  return {
    rumbleGain,
    rumbleCutoff,
    rumbleQ,
    aeroGain,
    aeroFreq,
    motorGain,
    motorFreq,
    clackGain,
    clackIntervalSec,
    pan,
  };
}

export function computeTrainAudioParams(input: TrainAudioInput, out?: TrainAudioParams): TrainAudioParams {
  if (!Number.isFinite(input.presence) || input.presence <= 0.005) {
    return writeTrainAudioParams(out, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  }

  const presence = clamp(input.presence, 0, 1);
  const distM = Math.max(0, Number.isFinite(input.distM) ? input.distM : 80);
  const speed = Math.max(0, Number.isFinite(input.speedMps) ? input.speedMps : 0);
  const pan = clamp(Number.isFinite(input.pan) ? input.pan : 0, -1, 1);
  const radialVel = clamp(Number.isFinite(input.radialVel) ? input.radialVel : 0, -120, 120);
  const doppler = clamp(343 / clamp(343 + radialVel, 260, 440), 0.78, 1.32);
  const flightDuck = input.flying ? (input.vehicle === 'airliner' ? 0.28 : 0.55) : 1.0;
  const airClarity = 1 - smooth01(distM, 60, 420) * 0.35;

  if (input.kind === 'shinkansen') {
    const speedAero = smooth01(speed, 10, 75);
    const aeroGain = clamp((0.02 + 0.09 * speedAero) * presence, 0, 0.11) * flightDuck;
    const aeroFreq = clamp((460 + speedAero * 540) * airClarity * doppler, 260, 1450);

    const rumbleBase = (0.016 + 0.048 * smooth01(speed, 8, 70)) * (input.elevated ? 1.15 : 1.0);
    const rumbleGain = clamp(rumbleBase * presence, 0, 0.082) * flightDuck;
    const rumbleCutoff = clamp(((input.elevated ? 150 : 210) + speedAero * 70) * airClarity, 105, 320);
    const rumbleQ = input.elevated ? 1.35 : 0.85;

    // Shinkansen traction motor hum is muted above 30 m/s as aerodynamic rush dominates
    const lowSpeedMotor = speed > 30 ? 0 : smooth01(speed, 1.5, 8) * (1 - smooth01(speed, 22, 30));
    const motorGain = clamp(0.011 * lowSpeedMotor * presence, 0, 0.012) * flightDuck;
    const motorFreq = lowSpeedMotor > 0 ? clamp((135 + speed * 8.5) * doppler, 95, 480) : 0;

    return writeTrainAudioParams(out, rumbleGain, rumbleCutoff, rumbleQ, aeroGain, aeroFreq, motorGain, motorFreq, 0, 0, pan);
  }

  if (input.kind === 'randen') {
    const speedNorm = smooth01(speed, 1.0, 13);
    const elevatedBoost = input.elevated ? 1.12 : 1.0;
    const rumbleGain = clamp((0.022 + 0.115 * speedNorm) * elevatedBoost * presence, 0, 0.16) * flightDuck;
    const rumbleCutoff = clamp(((input.elevated ? 140 : 205) + speedNorm * 75) * airClarity, 95, 320);
    const rumbleQ = input.elevated ? 1.35 : 0.9;

    const aeroGain = clamp(0.016 * smooth01(speed, 5, 16) * presence, 0, 0.022) * flightDuck;
    const aeroFreq = clamp((280 + speedNorm * 190) * airClarity * doppler, 200, 620);

    const motorGain = clamp((0.004 + 0.009 * smooth01(speed, 0.8, 12)) * presence, 0, 0.014) * flightDuck;
    const motorFreq = clamp((145 + speed * 14) * doppler, 110, 440);

    const clackActive = speed >= 1.2;
    const clackIntervalSec = clackActive ? clamp(14 / speed, 0.45, 12.0) : 0;
    const clackGain = clackActive
      ? clamp((0.024 + 0.068 * smooth01(speed, 2, 12)) * presence * airClarity, 0, 0.095) * flightDuck
      : 0;

    return writeTrainAudioParams(
      out,
      rumbleGain,
      rumbleCutoff,
      rumbleQ,
      aeroGain,
      aeroFreq,
      motorGain,
      motorFreq,
      clackGain,
      clackIntervalSec,
      pan,
    );
  }

  // Commuter (JR / Hankyu / Keihan — 25 m standard jointed rails)
  const speedNorm = smooth01(speed, 1.5, 28);
  const elevatedBoost = input.elevated ? 1.12 : 1.0;
  const rumbleGain = clamp((0.025 + 0.128 * speedNorm) * elevatedBoost * presence, 0, 0.16) * flightDuck;
  const rumbleCutoff = clamp(((input.elevated ? 145 : 215) + speedNorm * 85) * airClarity, 95, 340);
  const rumbleQ = input.elevated ? 1.35 : 0.85;

  const aeroGain = clamp(0.038 * smooth01(speed, 10, 32) * presence, 0, 0.045) * flightDuck;
  const aeroFreq = clamp((340 + speedNorm * 320) * airClarity * doppler, 220, 920);

  const motorGain = clamp((0.004 + 0.010 * smooth01(speed, 1.0, 22)) * presence, 0, 0.014) * flightDuck;
  const motorFreq = clamp((115 + speed * 9.5) * doppler, 90, 520);

  const clackActive = speed >= 1.5;
  const clackIntervalSec = clackActive ? clamp(25 / speed, 0.45, 17.0) : 0;
  const clackGain = clackActive
    ? clamp((0.025 + 0.075 * smooth01(speed, 3, 24)) * presence * airClarity, 0, 0.10) * flightDuck
    : 0;

  return writeTrainAudioParams(
    out,
    rumbleGain,
    rumbleCutoff,
    rumbleQ,
    aeroGain,
    aeroFreq,
    motorGain,
    motorFreq,
    clackGain,
    clackIntervalSec,
    pan,
  );
}

export interface CrossingAudioInput {
  active: boolean;
  intensity: number;
  distM?: number;
  pan: number;
  isTram: boolean;
  flying?: boolean;
  vehicle?: 'eagle' | 'airliner';
}

export interface CrossingAudioParams {
  active: boolean;
  bellGain: number;
  cutoffHz: number;
  strikeIntervalSec: number;
  pan: number;
}

export function computeCrossingAudioParams(input: CrossingAudioInput, out?: CrossingAudioParams): CrossingAudioParams {
  const intensity = Number.isFinite(input.intensity) ? clamp(input.intensity, 0, 1) : 0;
  if (!input.active || intensity <= 0.015) {
    if (out) {
      out.active = false;
      out.bellGain = 0;
      out.cutoffHz = 2400;
      out.strikeIntervalSec = 0.48;
      out.pan = 0;
      return out;
    }
    return { active: false, bellGain: 0, cutoffHz: 2400, strikeIntervalSec: 0.48, pan: 0 };
  }
  const flightDuck = input.flying ? (input.vehicle === 'airliner' ? 0.28 : 0.55) : 1.0;
  const bellGain = clamp(0.085 * intensity * flightDuck, 0, 0.085);
  const cutoffHz = lerp(1100, 5600, intensity);
  const strikeIntervalSec = input.isTram ? 0.54 : 0.48;
  const pan = clamp(Number.isFinite(input.pan) ? input.pan : 0, -1, 1);
  if (out) {
    out.active = true;
    out.bellGain = bellGain;
    out.cutoffHz = cutoffHz;
    out.strikeIntervalSec = strikeIntervalSec;
    out.pan = pan;
    return out;
  }
  return { active: true, bellGain, cutoffHz, strikeIntervalSec, pan };
}

export interface SeasonalAudioInput {
  aglM: number;
  nightFactor: number;
  sunAltDeg: number;
  clockHour: number;
  rainIntensity: number;
  snowIntensity: number;
  forestFactor: number;
  mountainFactor: number;
  urbanFactor: number;
  flying: boolean;
  vehicle: 'eagle' | 'airliner';
  spring: number;
  summer: number;
  autumn: number;
  winter: number;
  freshGreen?: number;
  groundY?: number;
  latDeg?: number;
}

export interface SeasonalAudioParams {
  leafGain: number;
  leafCutoff: number;
  leafQ: number;
  cicadaBedGain: number;
  uguisuWeight: number;
  springBirdWeight: number;
  dayCicadaWeight: number;
  higurashiWeight: number;
  autumnInsectWeight: number;
  winterHush: number;
}

export function computeSeasonalAudioParams(input: SeasonalAudioInput, out?: SeasonalAudioParams): SeasonalAudioParams {
  const agl = Math.max(0, Number.isFinite(input.aglM) ? input.aglM : 120);
  const night = clamp(input.nightFactor, 0, 1);
  const sunAlt = Number.isFinite(input.sunAltDeg) ? input.sunAltDeg : (1 - night) * 35 - night * 15;
  const hour = Number.isFinite(input.clockHour) ? ((input.clockHour % 24) + 24) % 24 : 12;
  const rain = clamp(input.rainIntensity, 0, 1);
  const rawSnow = clamp(input.snowIntensity, 0, 1);
  const forest = clamp(input.forestFactor, 0, 1);
  const mountain = clamp(input.mountainFactor, 0, 1);
  const urban = clamp(input.urbanFactor, 0, 1);
  const lat = Number.isFinite(input.latDeg) ? clamp(input.latDeg!, 20, 50) : DEFAULT_KYOTO_LAT_DEG;
  const elev = Number.isFinite(input.groundY) ? Math.max(0, input.groundY!) : DEFAULT_KYOTO_GROUND_Y;

  const subtropical = 1 - smooth01(lat, 28.5, 33.0);
  const latWinterFactor = smooth01(lat, 28.5, 33.5);
  const boreal = smooth01(lat, 37.5, 42.5);
  const highPeak = smooth01(elev, 1800, 2600);
  const snow = clamp(rawSnow * latWinterFactor, 0, 1);

  const rawSeasonSum =
    clamp(input.spring, 0, 1) +
    clamp(input.summer, 0, 1) +
    clamp(input.autumn, 0, 1) +
    clamp(input.winter, 0, 1);
  const rawFreshGreen = input.freshGreen !== undefined ? clamp(input.freshGreen, 0, 1) : 0;
  // When all 4 visual foliage weights are 0 (May auto-season: cherry blossoms ended, not yet peak summer)
  // or when `freshGreen` is explicitly provided, drive natural May fresh-green birdsong & gentle breeze.
  const effectiveFreshGreen = clamp(
    Math.max(rawFreshGreen, rawSeasonSum <= 1e-4 ? 1 : 0) * (1 - highPeak),
    0,
    1,
  );

  _seasonAdjScratch.spring = input.spring;
  _seasonAdjScratch.summer = input.summer;
  _seasonAdjScratch.autumn = input.autumn;
  _seasonAdjScratch.winter = input.winter;
  _seasonAdjScratch.freshGreen = effectiveFreshGreen;
  adjustSeasonsForLocation(_seasonAdjScratch, lat, elev, _seasonAdjScratch);
  const spring = _seasonAdjScratch.spring;
  const summer = _seasonAdjScratch.summer;
  const autumn = _seasonAdjScratch.autumn;
  const winter = _seasonAdjScratch.winter;
  const freshGreen = clamp(_seasonAdjScratch.freshGreen ?? 0, 0, 1);

  const isAirliner = input.flying && input.vehicle === 'airliner';
  const winterHush = clamp(winter * (0.65 + snow * 0.35 + boreal * 0.18) + snow * 0.25 * (1 - winter), 0, 1);

  // Leaf rustle character across the 4 seasons (strictly requires forestFactor > 0.05 & groundY < 2200 m;
  // above treeline, barren peaks are handled by the hollow alpine ridge wind branch instead).
  const seasonSum = spring + summer + autumn + winter;
  const wSp = seasonSum > 1e-4 ? spring / seasonSum : freshGreen > 1e-4 ? 0.75 : 0.35;
  const wSu = seasonSum > 1e-4 ? summer / seasonSum : freshGreen > 1e-4 ? 0.25 : 0.35;
  const wAu = seasonSum > 1e-4 ? autumn / seasonSum : freshGreen > 1e-4 ? 0 : 0.15;
  const wWi = seasonSum > 1e-4 ? winter / seasonSum : freshGreen > 1e-4 ? 0 : 0.15;

  const springCutoff = 760 + forest * 200;
  const summerCutoff = 680 + forest * 220;
  const autumnCutoff = 980 + clamp(forest * 0.7 + mountain * 0.3, 0, 1) * 540; // 980..1520 Hz crisp dry leaves
  const winterCutoff = 520 + mountain * 320; // 520..840 Hz narrow cold mountain ridge
  const leafCutoff = clamp(
    wSp * springCutoff + wSu * summerCutoff + wAu * autumnCutoff + wWi * winterCutoff,
    520,
    1550,
  );

  const winterQ = 1.55 + smooth01(mountain, 0.1, 0.55) * 0.55; // reaches 2.1 on winter mountains
  const leafQ = clamp(wSp * 1.05 + wSu * 0.95 + wAu * 1.25 + wWi * winterQ, 0.85, 2.15);

  const foliage = clamp(forest * 0.85 + mountain * 0.65, 0, 1);
  const leafAlt = 1 - smooth01(agl, 120, 420);
  const leafWeather = clamp(1 + rain * 0.25 - snow * 0.25, 0.5, 1.25);
  const winterFoliageScale = 1 - winter * (0.55 - mountain * 0.35);
  const freshGreenLeafLift = 1 + freshGreen * 0.12;
  const treelineLeafFade = 1 - smooth01(elev, 1750, 2200);
  const hasFoliage = forest > 0.05 && elev < 2200;
  const leafGain =
    isAirliner || !hasFoliage || foliage <= 0.01
      ? 0
      : clamp(
          (0.014 + foliage * 0.051) *
            smooth01(foliage, 0.01, 0.15) *
            leafAlt *
            leafWeather *
            winterFoliageScale *
            freshGreenLeafLift *
            treelineLeafFade *
            (input.flying ? 0.38 : 1.0),
          0,
          0.065,
        );

  // Delicate wildlife suppression under rain, snow, high altitude, high alpine peaks, or airliner cabin
  const wildlifeSuppressed = isAirliner || rain > 0.15 || snow > 0.15 || agl > 280 || highPeak >= 0.99;
  if (wildlifeSuppressed) {
    if (out) {
      out.leafGain = leafGain;
      out.leafCutoff = leafCutoff;
      out.leafQ = leafQ;
      out.cicadaBedGain = 0;
      out.uguisuWeight = 0;
      out.springBirdWeight = 0;
      out.dayCicadaWeight = 0;
      out.higurashiWeight = 0;
      out.autumnInsectWeight = 0;
      out.winterHush = winterHush;
      return out;
    }
    return {
      leafGain,
      leafCutoff,
      leafQ,
      cicadaBedGain: 0,
      uguisuWeight: 0,
      springBirdWeight: 0,
      dayCicadaWeight: 0,
      higurashiWeight: 0,
      autumnInsectWeight: 0,
      winterHush,
    };
  }

  const altFactor = 1 - smooth01(agl, 55, 280);
  const weatherFactor = (1 - smooth01(rain, 0.03, 0.15)) * (1 - smooth01(snow, 0.03, 0.15));
  const flightWildlife = input.flying ? 0.55 : 1.0;
  const wildlifeEnv = altFactor * weatherFactor * flightWildlife * (1 - highPeak);
  const insectWinterGate = winter >= 0.5 ? 0 : 1 - winter * 2;

  // Spring & May fresh-green: uguisu + daytime songbirds boosted in forests & morning (05:00..11:00 JST)
  const dayBirdGate = sunAlt > 2 ? smooth01(sunAlt, 2, 10) : 0;
  const morningFactor = smooth01(hour, 4.5, 6.0) * (1 - smooth01(hour, 10.0, 12.0));
  const morningBoost = 0.52 + 0.48 * morningFactor;
  const uguisuHabitat = clamp(0.22 + forest * 0.68 + mountain * 0.22 - urban * 0.15, 0.1, 1.0);
  const birdHabitat = clamp(0.32 + forest * 0.55 + mountain * 0.18 - urban * 0.10, 0.15, 1.0);
  const effSpringBirdSeason = Math.max(spring, freshGreen * 0.65);
  const birdSeason =
    seasonSum > 1e-4
      ? Math.max(spring * 1.0 + summer * 0.38 + autumn * 0.45 + winter * 0.15, freshGreen * 0.72)
      : Math.max(freshGreen * 0.72, 0.5) * (1 - winter * 0.85);

  const uguisuWeight = clamp(
    effSpringBirdSeason * dayBirdGate * morningBoost * uguisuHabitat * wildlifeEnv * (1 - winter * 0.85),
    0,
    1,
  );
  const springBirdWeight = clamp(birdSeason * dayBirdGate * morningBoost * birdHabitat * wildlifeEnv, 0, 1);

  // Summer: bright daytime minmin-zemi & chorus (> 6 deg) vs dawn/dusk higurashi ([-4, +14] deg).
  // May fresh-green (`freshGreen > 0`) suppresses midsummer cicadas even when mild early-summer breeze weight is present.
  const cicadaSeasonGate = clamp(1 - freshGreen * 0.9, 0, 1);
  const higurashiSun =
    sunAlt > -4 && sunAlt < 14 ? smooth01(sunAlt, -4, 2) * (1 - smooth01(sunAlt, 7, 14)) : 0;
  const dayCicadaSun = sunAlt > 6 ? smooth01(sunAlt, 6, 18) : 0;
  const cicadaHabitat = clamp(0.45 + forest * 0.45 + mountain * 0.22 - urban * 0.12, 0.3, 1.0);
  const higurashiHabitat = clamp(0.32 + forest * 0.52 + mountain * 0.30 - urban * 0.12, 0.2, 1.0);
  const subtropicalCicadaBoost = 1 + 0.18 * subtropical;
  const cicadaBedCap = 0.022 * subtropicalCicadaBoost;

  const dayCicadaWeight = clamp(
    summer * cicadaSeasonGate * dayCicadaSun * cicadaHabitat * wildlifeEnv * insectWinterGate * subtropicalCicadaBoost,
    0,
    1,
  );
  const cicadaBedGain = clamp(
    0.022 *
      summer *
      cicadaSeasonGate *
      dayCicadaSun *
      cicadaHabitat *
      wildlifeEnv *
      insectWinterGate *
      subtropicalCicadaBoost,
    0,
    cicadaBedCap,
  );
  const higurashiWeight = clamp(
    summer * cicadaSeasonGate * higurashiSun * higurashiHabitat * wildlifeEnv * insectWinterGate,
    0,
    1,
  );

  // Autumn: evening/night suzumushi & koorogi chorus (nightFactor > 0.25 or sunAltDeg < 5 deg)
  const autumnEveningGate =
    night > 0.25 || sunAlt < 5
      ? Math.max(
          night > 0.25 ? 0.45 + 0.55 * smooth01(night, 0.25, 0.7) : 0,
          sunAlt < 5 ? 0.45 + 0.55 * (1 - smooth01(sunAlt, -4, 5)) : 0,
        )
      : 0;
  const autumnHabitat = clamp(0.38 + forest * 0.48 + mountain * 0.24 - urban * 0.10, 0.24, 1.0);
  const autumnInsectWeight = clamp(
    autumn * autumnEveningGate * autumnHabitat * wildlifeEnv * insectWinterGate,
    0,
    1,
  );

  if (out) {
    out.leafGain = leafGain;
    out.leafCutoff = leafCutoff;
    out.leafQ = leafQ;
    out.cicadaBedGain = cicadaBedGain;
    out.uguisuWeight = uguisuWeight;
    out.springBirdWeight = springBirdWeight;
    out.dayCicadaWeight = dayCicadaWeight;
    out.higurashiWeight = higurashiWeight;
    out.autumnInsectWeight = autumnInsectWeight;
    out.winterHush = winterHush;
    return out;
  }

  return {
    leafGain,
    leafCutoff,
    leafQ,
    cicadaBedGain,
    uguisuWeight,
    springBirdWeight,
    dayCicadaWeight,
    higurashiWeight,
    autumnInsectWeight,
    winterHush,
  };
}

// Reusable module-level scratch structs for zero-GC per-frame update() computation.
const _ambientInputScratch: AmbientAudioInput = {
  aglM: 0,
  nightFactor: 0,
  rainIntensity: 0,
  snowIntensity: 0,
  urbanFactor: 0,
  flying: false,
  vehicle: 'eagle',
  forestFactor: undefined,
  mountainFactor: undefined,
  waterFactor: undefined,
  oceanFactor: undefined,
  coastSurfFactor: undefined,
  lakeFactor: undefined,
  alpineWindFactor: undefined,
  airportFactor: undefined,
  groundY: DEFAULT_KYOTO_GROUND_Y,
  latDeg: DEFAULT_KYOTO_LAT_DEG,
  airlinerCockpit: false,
  roadProximity: undefined,
  winterFactor: undefined,
  freshGreenFactor: undefined,
};
const _ambientParamsScratch: AmbientAudioParams = {
  cityGain: 0,
  cityCutoff: 240,
  breezeGain: 0,
  breezeFreq: 320,
  rainGain: 0,
  rainFreq: 1200,
  natureFactor: 0,
  nightCricketFactor: 0,
  waterGain: 0,
  winterHush: 0,
  surfSwellGain: 0,
  surfSwellFreq: 180,
  surfFoamGain: 0,
  surfFoamFreq: 1020,
  lakeShimmerGain: 0,
  lakeShimmerFreq: 720,
  alpineWindGain: 0,
  alpineWindFreq: 360,
  alpineWindQ: 2.15,
  airportHumGain: 0,
  airportHumCutoff: 185,
  airportJetWeight: 0,
};
const _seasonalInputScratch: SeasonalAudioInput = {
  aglM: 0,
  nightFactor: 0,
  sunAltDeg: 0,
  clockHour: 12,
  rainIntensity: 0,
  snowIntensity: 0,
  forestFactor: 0,
  mountainFactor: 0,
  urbanFactor: 0,
  flying: false,
  vehicle: 'eagle',
  spring: 0,
  summer: 0,
  autumn: 0,
  winter: 0,
  freshGreen: 0,
  groundY: DEFAULT_KYOTO_GROUND_Y,
  latDeg: DEFAULT_KYOTO_LAT_DEG,
};
const _seasonalParamsScratch: SeasonalAudioParams = {
  leafGain: 0,
  leafCutoff: 760,
  leafQ: 1.0,
  cicadaBedGain: 0,
  uguisuWeight: 0,
  springBirdWeight: 0,
  dayCicadaWeight: 0,
  higurashiWeight: 0,
  autumnInsectWeight: 0,
  winterHush: 0,
};
const _trainInputScratch: TrainAudioInput = {
  presence: 0,
  distM: 0,
  speedMps: 0,
  pan: 0,
  kind: 'commuter',
  elevated: false,
  radialVel: 0,
  flying: false,
  vehicle: 'eagle',
};
const _trainParamsScratch: TrainAudioParams = {
  rumbleGain: 0,
  rumbleCutoff: 0,
  rumbleQ: 0,
  aeroGain: 0,
  aeroFreq: 0,
  motorGain: 0,
  motorFreq: 0,
  clackGain: 0,
  clackIntervalSec: 0,
  pan: 0,
};
const _crossingInputScratch: CrossingAudioInput = {
  active: false,
  intensity: 0,
  distM: 0,
  pan: 0,
  isTram: false,
  flying: false,
  vehicle: 'eagle',
};
const _crossingParamsScratch: CrossingAudioParams = {
  active: false,
  bellGain: 0,
  cutoffHz: 2400,
  strikeIntervalSec: 0.48,
  pan: 0,
};
const INACTIVE_CROSSING_PARAMS: Readonly<CrossingAudioParams> = {
  active: false,
  bellGain: 0,
  cutoffHz: 2400,
  strikeIntervalSec: 0.48,
  pan: 0,
};
const _eagleInputScratch: EagleAudioInput = {
  active: false,
  phase: 'flying',
  speed: 0,
  vy: 0,
  bankDeg: 0,
  boostBlend: 0,
  diveTuck: 0,
  spreadBrake: 0,
  thermalLift: 0,
  cloudVeil: 0,
  gLoad: undefined,
};
const _eagleParamsScratch: EagleAudioParams = {
  windGain: 0,
  windFreq: 280,
  diveGain: 0,
  diveFreq: 800,
  diveQ: 2.4,
  thermalGain: 0,
  thermalFreq: 0,
  pan: 0,
};
const _airlinerInputScratch: AirlinerAudioInput = {
  active: false,
  phase: 'flying',
  speed: 0,
  engineN1: 0,
  bankDeg: 0,
  spoilers: 0,
  reverser: 0,
  cameraMode: 'chase',
  cloudVeil: 0,
  gearDeploy: undefined,
  gLoad: undefined,
  observerDistM: undefined,
  radialVelMps: undefined,
  exhaustCone: undefined,
  rolloutRumble: undefined,
  replaySpeed: undefined,
  windTurbulence: undefined,
};
const _airlinerParamsScratch: AirlinerAudioParams = {
  humFreq: 52,
  humGain: 0,
  humCutoff: 180,
  whineFreq: 860,
  whineGain: 0,
  subJetFreq: 80,
  subJetGain: 0,
  jetFreq: 195,
  jetGain: 0,
  crackleFreq: 620,
  crackleGain: 0,
  airGain: 0,
  airFreq: 280,
  hissGain: 0,
  hissFreq: 1650,
  brakeGain: 0,
  brakeFreq: 360,
  brakeQ: 1.3,
  cabinPackGain: 0,
  cabinPackFreq: 680,
  runwayJointGain: 0,
  runwayJointIntervalSec: 0,
  pan: 0,
};

export interface HeroAudioFrame {
  dt: number;
  aglM: number;
  nightFactor: number;
  rainIntensity: number;
  snowIntensity: number;
  stormFlash: number;
  urbanFactor: number;
  flying: boolean;
  vehicle: 'eagle' | 'airliner';
  forestFactor?: number;
  mountainFactor?: number;
  waterFactor?: number;
  oceanFactor?: number;
  coastSurfFactor?: number;
  lakeFactor?: number;
  alpineWindFactor?: number;
  airportFactor?: number;
  groundY?: number;
  latDeg?: number;
  roadProximity?: number;
  sunAltDeg?: number;
  clockHour?: number;
  seasons?: HeroAudioSeasons;
  carPass?: HeroAudioCarPass;
  train?: HeroAudioTrain;
  crossing?: HeroAudioCrossing;
  eagle?: {
    phase: EagleFlightPhase;
    speed: number;
    vy: number;
    bankDeg: number;
    boostBlend: number;
    flapPhase: number;
    flapAmp: number;
    diveTuck: number;
    spreadBrake: number;
    thermalLift: number;
    cloudVeil: number;
    gLoad?: number;
  };
  airliner?: {
    phase: AirlinerPhase;
    speed: number;
    engineN1: number;
    bankDeg: number;
    spoilers: number;
    reverser: number;
    cameraMode: AirlinerCameraMode;
    stallWarning: boolean;
    gearWarning: boolean;
    cloudVeil: number;
    gearDeploy?: number;
    gLoad?: number;
    observerDistM?: number;
    radialVelMps?: number;
    exhaustCone?: number;
    rolloutRumble?: number;
    replaySpeed?: number;
    windTurbulence?: number;
  };
}

export interface HeroAudioController {
  readonly mode: SoundMode;
  readonly ready: boolean;
  setMode(mode: SoundMode): void;
  unlock(): void;
  setHidden(hidden: boolean): void;
  update(frame: HeroAudioFrame): void;
  playModeChime(kind: 'flight-enter' | 'eagle' | 'airliner' | 'itami' | 'takeoff' | 'stopped'): void;
  playFlapChange(flaps: FlapsSetting): void;
  playGearToggle(down: boolean): void;
  playCameraClick(): void;
  playTouchdown(grade: TouchdownGrade, sinkMps: number, gearWasDown: boolean): void;
  playNoseTouchdown(speedMps?: number): void;
  playGpwsCallout(altM: number): void;
  playEagleEvent(kind: 'land' | 'takeoff' | 'roll' | 'bump'): void;
  dispose(): void;
}

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/**
 * Cooperatively generate a seamless loopable pink- or white-noise AudioBuffer in small time slices
 * so unlocking audio on a user click never stalls the main thread on slow mobile CPUs.
 *
 * Uses filter warm-up (pink), sub-20 Hz wander removal, and a true overlap-add equal-power
 * crossfade (synthesizing `fade` continuation samples past `length - 1` and folding them into
 * `[0, fade)` via sin/cos) so the loop boundary has zero step discontinuity and zero -3 dB dip.
 */
function buildNoiseBufferAsync(
  ctx: AudioContext,
  seconds: number,
  pink: boolean,
  isCancelled: () => boolean,
  onReady: (buf: AudioBuffer) => void,
): void {
  const sr = Math.max(8000, Number.isFinite(ctx.sampleRate) ? ctx.sampleRate : 48000);
  const length = Math.max(1, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(1, length, sr);
  const data = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  let hpPrevIn = 0;
  let hpPrevOut = 0;
  const hpAlpha = Math.exp((-2 * Math.PI * 22) / sr);
  let seed = pink ? 0x51a7c3 : 0x9b2d17;
  const nextSample = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const white = (seed / 0xffffffff) * 2 - 1;
    if (!pink) return white * 0.55;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    const raw = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.082;
    b6 = white * 0.115926;
    // Remove sub-22 Hz random-walk wander so long pink loops have uniform broadband energy without periodic lumps.
    const hp = hpAlpha * (hpPrevOut + raw - hpPrevIn);
    hpPrevIn = raw;
    hpPrevOut = hp;
    return hp;
  };
  // Pre-warm pink filter state so sample 0 begins at steady-state energy rather than ramping up from zero.
  if (pink) {
    for (let w = 0; w < 2048; w++) nextSample();
  }
  let i = 0;
  const CHUNK = 96000;

  const step = () => {
    if (isCancelled()) return;
    const end = Math.min(length, i + CHUNK);
    for (; i < end; i++) {
      data[i] = nextSample();
    }
    if (i < length) {
      setTimeout(step, 0);
      return;
    }
    // True overlap-add equal-power wrap: continue generating `fade` tail samples right past
    // `length - 1` and fold them into `[0, fade)` with sin/cos weights so:
    // - `data[0] === tail[0]` (exact sample-continuous continuation of `data[length - 1]`)
    // - `sin²(θ) + cos²(θ) === 1` (constant RMS loudness, zero -3 dB dip across the seam).
    const fade = Math.min(Math.floor(length * 0.08), Math.floor(sr * 0.25));
    if (fade > 1) {
      const halfPi = Math.PI * 0.5;
      for (let k = 0; k < fade; k++) {
        const tailSample = nextSample();
        const angle = (k / fade) * halfPi;
        data[k] = data[k] * Math.sin(angle) + tailSample * Math.cos(angle);
      }
    }
    if (!isCancelled()) onReady(buf);
  };
  setTimeout(step, 0);
}

/**
 * Create the procedural Web Audio soundscape for the 3D Kyoto/Kansai map:
 * - Warm arcade-charming Boeing 787 airliner engine, flaps, gear, cabin chime & touchdown jingles
 * - Dynamic eagle wind-rush, dive whistle & wingbeat-phase-synced feather whooshes
 * - Altitude-, weather-, and time-of-day-aware Kyoto/Osaka city & nature ambience
 * Zero external audio downloads; suspends cleanly when muted or tab hidden.
 */
export function createHeroAudio(initialMode: SoundMode = 'on'): HeroAudioController {
  let mode: SoundMode = parseSoundMode(initialMode);
  let hidden = typeof document !== 'undefined' ? document.hidden : false;
  let ctx: AudioContext | null = null;
  let disposed = false;
  let suspendTimer: ReturnType<typeof setTimeout> | null = null;
  let hydrateTimer: ReturnType<typeof setTimeout> | null = null;
  let hydrateRaf = 0;
  let unlockTimer: ReturnType<typeof setTimeout> | null = null;
  let unlockRaf = 0;
  let unlockScheduled = false;
  let pendingChime: 'flight-enter' | 'eagle' | 'airliner' | 'itami' | 'takeoff' | 'stopped' | null = null;
  let hydrationStarted = false;
  let baseGraphReady = false;
  let rainBranchReady = false;
  let airlinerBranchReady = false;
  let trafficBranchReady = false;
  let natureBranchReady = false;
  let trainBranchReady = false;
  let crossingBranchReady = false;
  let cicadaBranchReady = false;
  let oceanSurfBranchReady = false;
  let lakeBranchReady = false;
  let alpineWindBranchReady = false;
  let airportBranchReady = false;
  let eagleThermalBranchReady = false;

  // Global one-shot voice cap tracking (SFX reserve 4 of MAX_ONE_SHOT_VOICES)
  let activeOneShotVoices = 0;
  const voiceTimers = new Set<ReturnType<typeof setTimeout>>();
  const scheduledEventTimers = new Set<ReturnType<typeof setTimeout>>();

  const clearScheduledEventTimers = () => {
    for (const timer of scheduledEventTimers) {
      clearTimeout(timer);
      voiceTimers.delete(timer);
    }
    scheduledEventTimers.clear();
  };

  // Persistent synthesis graph nodes (zero per-frame allocations)
  let masterGain: GainNode | null = null;
  let pinkBuffer: AudioBuffer | null = null;
  let whiteBuffer: AudioBuffer | null = null;

  // Ambient nodes
  let cityFilter: BiquadFilterNode | null = null;
  let cityGain: GainNode | null = null;
  let breezeFilter: BiquadFilterNode | null = null;
  let breezeGain: GainNode | null = null;
  let rainFilter: BiquadFilterNode | null = null;
  let rainGain: GainNode | null = null;

  // Lazy environmental branches (traffic, leaf rustle, train, crossing bell, summer cicada bed)
  let carFilter: BiquadFilterNode | null = null;
  let carGain: GainNode | null = null;
  let carPanner: StereoPannerNode | null = null;
  let leafFilter: BiquadFilterNode | null = null;
  let leafGainNode: GainNode | null = null;
  let cicadaFilter: BiquadFilterNode | null = null;
  let cicadaGainNode: GainNode | null = null;
  let trainPanner: StereoPannerNode | null = null;
  let trainRumbleFilter: BiquadFilterNode | null = null;
  let trainRumbleGain: GainNode | null = null;
  let trainAeroFilter: BiquadFilterNode | null = null;
  let trainAeroGain: GainNode | null = null;
  let trainMotorOsc: OscillatorNode | null = null;
  let trainMotorGain: GainNode | null = null;
  let crossingFilter: BiquadFilterNode | null = null;
  let crossingGain: GainNode | null = null;
  let crossingPanner: StereoPannerNode | null = null;
  let surfSwellFilter: BiquadFilterNode | null = null;
  let surfSwellGain: GainNode | null = null;
  let surfSwellPanner: StereoPannerNode | null = null;
  let surfFoamFilter: BiquadFilterNode | null = null;
  let surfFoamGain: GainNode | null = null;
  let surfFoamPanner: StereoPannerNode | null = null;
  let lakeFilter: BiquadFilterNode | null = null;
  let lakeGainNode: GainNode | null = null;
  let alpineWindFilter: BiquadFilterNode | null = null;
  let alpineWindGain: GainNode | null = null;
  let alpineWindPanner: StereoPannerNode | null = null;
  let airportHumFilter: BiquadFilterNode | null = null;
  let airportHumGain: GainNode | null = null;

  // Eagle nodes
  let eagleWindFilter: BiquadFilterNode | null = null;
  let eagleWindGain: GainNode | null = null;
  let eagleDiveFilter: BiquadFilterNode | null = null;
  let eagleDiveGain: GainNode | null = null;
  let eagleThermalFilter: BiquadFilterNode | null = null;
  let eagleThermalGain: GainNode | null = null;
  let eaglePanner: StereoPannerNode | null = null;

  // Airliner nodes (Boeing 787-8 GEnx-1B physical acoustic model: 4 oscillators + multi-band jet/aero noise)
  let planeHumOscA: OscillatorNode | null = null;
  let planeHumOscB: OscillatorNode | null = null;
  let planeHumOscC: OscillatorNode | null = null;
  let planeHumFilter: BiquadFilterNode | null = null;
  let planeHumGain: GainNode | null = null;
  let planeWhineOsc: OscillatorNode | null = null;
  let planeWhineFilter: BiquadFilterNode | null = null;
  let planeWhineGain: GainNode | null = null;
  let planeSubJetFilterA: BiquadFilterNode | null = null;
  let planeSubJetFilterB: BiquadFilterNode | null = null;
  let planeSubJetGain: GainNode | null = null;
  let planeJetFilter: BiquadFilterNode | null = null;
  let planeJetGain: GainNode | null = null;
  let planeCrackleFilter: BiquadFilterNode | null = null;
  let planeCrackleGain: GainNode | null = null;
  let nextRunwayJointAt = 0;
  let planeAirFilter: BiquadFilterNode | null = null;
  let planeAirGain: GainNode | null = null;
  let planeHissFilter: BiquadFilterNode | null = null;
  let planeHissGain: GainNode | null = null;
  let planeBrakeFilter: BiquadFilterNode | null = null;
  let planeBrakeGain: GainNode | null = null;
  let planeCabinPackFilter: BiquadFilterNode | null = null;
  let planeCabinPackGain: GainNode | null = null;
  let planePanner: StereoPannerNode | null = null;

  // Event & timer tracking
  let prevFlapPhase = NaN;
  let prevStormFlash = 0;
  let leafGustPhase = 0;
  let surfWavePhase = 0;
  let nextWarnAt = 0;
  let nextChirpAt = 0;
  let nextCicadaAt = 0;
  let nextCricketAt = 0;
  let nextCityPulseAt = 0;
  let nextTrainClackAt = 0;
  let nextCrossingBellAt = 0;
  let nextAirportJetAt = 0;
  const adjustedSeasonsScratch: HeroAudioSeasons = { spring: 0, summer: 0, autumn: 0, winter: 0 };

  const canPlay = () => !disposed && !hidden && mode !== 'off' && ctx !== null && ctx.state === 'running';
  const canScheduleOneShot = () => !disposed && !hidden && mode !== 'off' && ctx !== null && masterGain !== null;

  let noiseBedIndex = 0;
  const makeLoopedNoise = (ac: AudioContext, buf: AudioBuffer, playbackRate = 1) => {
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    if (src.playbackRate && playbackRate !== 1) {
      src.playbackRate.value = playbackRate;
    }
    const idx = noiseBedIndex++;
    const dur = Number.isFinite(buf.duration) ? buf.duration : 0;
    if (dur > 0.25) {
      const offset = ((idx * 0.6180339887) % 1) * dur;
      src.start(0, offset);
    } else {
      src.start();
    }
    return src;
  };

  const wireBaseGraph = (ac: AudioContext, master: GainNode) => {
    if (baseGraphReady || disposed || ctx !== ac || !pinkBuffer || !whiteBuffer) return;
    baseGraphReady = true;

    // 1. City & Sky Ambience (mutually detuned rates + golden-ratio offsets prevent phase-locked loops)
    const citySrc = makeLoopedNoise(ac, pinkBuffer, 0.967);
    cityFilter = ac.createBiquadFilter();
    cityFilter.type = 'lowpass';
    cityFilter.frequency.value = 260;
    cityFilter.Q.value = 0.65;
    cityGain = ac.createGain();
    cityGain.gain.value = 0;
    citySrc.connect(cityFilter);
    cityFilter.connect(cityGain);
    cityGain.connect(master);

    const breezeSrc = makeLoopedNoise(ac, pinkBuffer, 1.031);
    breezeFilter = ac.createBiquadFilter();
    breezeFilter.type = 'bandpass';
    breezeFilter.frequency.value = 420;
    breezeFilter.Q.value = 0.9;
    breezeGain = ac.createGain();
    breezeGain.gain.value = 0;
    breezeSrc.connect(breezeFilter);
    breezeFilter.connect(breezeGain);
    breezeGain.connect(master);

    // 2. Eagle Flight Wind + Dive Whistle
    eaglePanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const eagleOut: AudioNode = eaglePanner ?? master;
    if (eaglePanner) eaglePanner.connect(master);

    const ewSrc = makeLoopedNoise(ac, pinkBuffer, 1.0);
    eagleWindFilter = ac.createBiquadFilter();
    eagleWindFilter.type = 'bandpass';
    eagleWindFilter.frequency.value = 340;
    eagleWindFilter.Q.value = 0.85;
    eagleWindGain = ac.createGain();
    eagleWindGain.gain.value = 0;
    ewSrc.connect(eagleWindFilter);
    eagleWindFilter.connect(eagleWindGain);
    eagleWindGain.connect(eagleOut);

    const edSrc = makeLoopedNoise(ac, whiteBuffer, 0.983);
    eagleDiveFilter = ac.createBiquadFilter();
    eagleDiveFilter.type = 'bandpass';
    eagleDiveFilter.frequency.value = 950;
    eagleDiveFilter.Q.value = 2.4;
    eagleDiveGain = ac.createGain();
    eagleDiveGain.gain.value = 0;
    edSrc.connect(eagleDiveFilter);
    eagleDiveFilter.connect(eagleDiveGain);
    eagleDiveGain.connect(eagleOut);
  };

  /** Lazily construct the rain noise branch only when weather actually produces precipitation. */
  const ensureRainBranch = () => {
    if (rainBranchReady || disposed || !ctx || !masterGain || !whiteBuffer) return;
    rainBranchReady = true;
    const rainSrc = makeLoopedNoise(ctx, whiteBuffer);
    rainFilter = ctx.createBiquadFilter();
    rainFilter.type = 'bandpass';
    rainFilter.frequency.value = 1500;
    rainFilter.Q.value = 0.7;
    rainGain = ctx.createGain();
    rainGain.gain.value = 0;
    rainSrc.connect(rainFilter);
    rainFilter.connect(rainGain);
    rainGain.connect(masterGain);
  };

  /** Lazily construct the airliner synthesis branch only when flying the Boeing 787-8 (exact 4 oscillators). */
  const ensureAirlinerBranch = () => {
    if (airlinerBranchReady || disposed || !ctx || !masterGain || !pinkBuffer) return;
    airlinerBranchReady = true;
    const ac = ctx;
    const master = masterGain;
    planePanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const planeOut: AudioNode = planePanner ?? master;
    if (planePanner) planePanner.connect(master);

    // 1. Twin GEnx-1B wide-chord fan blade-passage buzzsaw (sawtooth pair with natural twin-engine
    //    RPM beating + 0.5x sub-octave shaft body resonance — zero musical chords)
    planeHumOscA = ac.createOscillator();
    planeHumOscA.type = 'sawtooth';
    planeHumOscA.frequency.value = 54;
    planeHumOscB = ac.createOscillator();
    planeHumOscB.type = 'sawtooth';
    planeHumOscB.frequency.value = 55.03;
    planeHumOscC = ac.createOscillator();
    planeHumOscC.type = 'sine';
    planeHumOscC.frequency.value = 27; // 0.5x turbine shaft / fuselage sub-harmonic
    const fanMixA = ac.createGain();
    fanMixA.gain.value = 0.34;
    const fanMixB = ac.createGain();
    fanMixB.gain.value = 0.34;
    const subShaftGain = ac.createGain();
    subShaftGain.gain.value = 0.44;
    planeHumFilter = ac.createBiquadFilter();
    planeHumFilter.type = 'lowpass';
    planeHumFilter.frequency.value = 210;
    planeHumFilter.Q.value = 0.85;
    planeHumGain = ac.createGain();
    planeHumGain.gain.value = 0;

    // Gentle tanh soft-clipper gives authentic transonic fan-tip shockwave warmth on real Web Audio
    let humPreFilter: AudioNode = planeHumFilter;
    if (typeof ac.createWaveShaper === 'function') {
      const shaper = ac.createWaveShaper();
      const curve = new Float32Array(256);
      for (let i = 0; i < 256; i++) {
        const x = (i / 255) * 2 - 1;
        curve[i] = Math.tanh(x * 1.9);
      }
      shaper.curve = curve;
      shaper.oversample = 'none';
      shaper.connect(planeHumFilter);
      humPreFilter = shaper;
    }

    planeHumOscA.connect(fanMixA);
    fanMixA.connect(humPreFilter);
    planeHumOscB.connect(fanMixB);
    fanMixB.connect(humPreFilter);
    planeHumOscC.connect(subShaftGain);
    subShaftGain.connect(planeHumFilter);
    planeHumFilter.connect(planeHumGain);
    planeHumGain.connect(planeOut);
    planeHumOscA.start();
    planeHumOscB.start();
    planeHumOscC.start();

    // 2. Narrow-band high-bypass compressor / intake whine (soft filtered turbine spool)
    planeWhineOsc = ac.createOscillator();
    planeWhineOsc.type = 'sine';
    planeWhineOsc.frequency.value = 1180;
    planeWhineFilter = ac.createBiquadFilter();
    planeWhineFilter.type = 'bandpass';
    planeWhineFilter.frequency.value = 1180;
    planeWhineFilter.Q.value = 2.8;
    planeWhineGain = ac.createGain();
    planeWhineGain.gain.value = 0;
    planeWhineOsc.connect(planeWhineFilter);
    planeWhineFilter.connect(planeWhineGain);
    planeWhineGain.connect(planeOut);
    planeWhineOsc.start();

    // 3. Dominant sub-bass turbofan exhaust wash (cascaded 24 dB/oct lowpass on pink noise -> deep chest rumble)
    const planeSubSrc = makeLoopedNoise(ac, pinkBuffer);
    planeSubJetFilterA = ac.createBiquadFilter();
    planeSubJetFilterA.type = 'lowpass';
    planeSubJetFilterA.frequency.value = 96;
    planeSubJetFilterA.Q.value = 0.72;
    planeSubJetFilterB = ac.createBiquadFilter();
    planeSubJetFilterB.type = 'lowpass';
    planeSubJetFilterB.frequency.value = 96;
    planeSubJetFilterB.Q.value = 0.72;
    planeSubJetGain = ac.createGain();
    planeSubJetGain.gain.value = 0;
    planeSubSrc.connect(planeSubJetFilterA);
    planeSubJetFilterA.connect(planeSubJetFilterB);
    planeSubJetFilterB.connect(planeSubJetGain);
    planeSubJetGain.connect(planeOut);

    // 4. Mid-band bypass jet shear-layer roar
    const planeJetSrc = makeLoopedNoise(ac, pinkBuffer);
    planeJetFilter = ac.createBiquadFilter();
    planeJetFilter.type = 'bandpass';
    planeJetFilter.frequency.value = 260;
    planeJetFilter.Q.value = 0.74;
    planeJetGain = ac.createGain();
    planeJetGain.gain.value = 0;
    planeJetSrc.connect(planeJetFilter);
    planeJetFilter.connect(planeJetGain);
    planeJetGain.connect(planeOut);

    // 4b. High-thrust jet exhaust shear-layer crackle (zero oscillators; asymmetric soft-clipped pink noise)
    const planeCrackleSrc = makeLoopedNoise(ac, pinkBuffer);
    planeCrackleFilter = ac.createBiquadFilter();
    planeCrackleFilter.type = 'bandpass';
    planeCrackleFilter.frequency.value = 640;
    planeCrackleFilter.Q.value = 0.95;
    planeCrackleGain = ac.createGain();
    planeCrackleGain.gain.value = 0;
    let crackleIn: AudioNode = planeCrackleFilter;
    if (typeof ac.createWaveShaper === 'function') {
      const cShaper = ac.createWaveShaper();
      const cCurve = new Float32Array(256);
      for (let i = 0; i < 256; i++) {
        const x = (i / 255) * 2 - 1;
        // Asymmetric supersonic exhaust crackle saturation (positive pressure spikes sharper than rarefactions)
        cCurve[i] = x >= 0 ? Math.tanh(x * 3.4) : Math.tanh(x * 1.55) * 0.72;
      }
      cShaper.curve = cCurve;
      cShaper.oversample = 'none';
      cShaper.connect(planeCrackleFilter);
      crackleIn = cShaper;
    }
    planeCrackleSrc.connect(crackleIn);
    planeCrackleFilter.connect(planeCrackleGain);
    planeCrackleGain.connect(planeOut);

    // 5. Fuselage aerodynamic slipstream & G-load wing buffet
    const paSrc = makeLoopedNoise(ac, pinkBuffer);
    planeAirFilter = ac.createBiquadFilter();
    planeAirFilter.type = 'bandpass';
    planeAirFilter.frequency.value = 460;
    planeAirFilter.Q.value = 0.70;
    planeAirGain = ac.createGain();
    planeAirGain.gain.value = 0;
    paSrc.connect(planeAirFilter);
    planeAirFilter.connect(planeAirGain);
    planeAirGain.connect(planeOut);

    // 6. High-speed nose-cone / windshield slipstream hiss (reuses whiteBuffer, zero extra AudioBuffers)
    if (whiteBuffer) {
      const phSrc = makeLoopedNoise(ac, whiteBuffer);
      planeHissFilter = ac.createBiquadFilter();
      planeHissFilter.type = 'bandpass';
      planeHissFilter.frequency.value = 2200;
      planeHissFilter.Q.value = 0.85;
      planeHissGain = ac.createGain();
      planeHissGain.gain.value = 0;
      phSrc.connect(planeHissFilter);
      planeHissFilter.connect(planeHissGain);
      planeHissGain.connect(planeOut);
    }

    // 7. Reverse-thrust cascade bucket roar, spoiler drag buffet & landing-gear cavity turbulence
    const pbSrc = makeLoopedNoise(ac, pinkBuffer);
    planeBrakeFilter = ac.createBiquadFilter();
    planeBrakeFilter.type = 'bandpass';
    planeBrakeFilter.frequency.value = 360;
    planeBrakeFilter.Q.value = 1.3;
    planeBrakeGain = ac.createGain();
    planeBrakeGain.gain.value = 0;
    pbSrc.connect(planeBrakeFilter);
    planeBrakeFilter.connect(planeBrakeGain);
    planeBrakeGain.connect(planeOut);

    // 8. Flight-deck avionics cooling & Boeing 787 electric ECS cabin air-conditioning packs (0 oscillators)
    const packSrc = makeLoopedNoise(ac, pinkBuffer);
    planeCabinPackFilter = ac.createBiquadFilter();
    planeCabinPackFilter.type = 'bandpass';
    planeCabinPackFilter.frequency.value = 690;
    planeCabinPackFilter.Q.value = 1.45;
    planeCabinPackGain = ac.createGain();
    planeCabinPackGain.gain.value = 0;
    packSrc.connect(planeCabinPackFilter);
    planeCabinPackFilter.connect(planeCabinPackGain);
    planeCabinPackGain.connect(planeOut);
  };

  /** Lazily construct the passing-traffic swoosh branch only when real vehicle pass-bys occur. */
  const ensureTrafficBranch = () => {
    if (trafficBranchReady || disposed || !ctx || !masterGain || !pinkBuffer) return;
    trafficBranchReady = true;
    const ac = ctx;
    carPanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const out: AudioNode = carPanner ?? masterGain;
    if (carPanner) carPanner.connect(masterGain);

    const src = makeLoopedNoise(ac, pinkBuffer);
    carFilter = ac.createBiquadFilter();
    carFilter.type = 'bandpass';
    carFilter.frequency.value = 380;
    carFilter.Q.value = 1.15;
    carGain = ac.createGain();
    carGain.gain.value = 0;
    src.connect(carFilter);
    carFilter.connect(carGain);
    carGain.connect(out);
  };

  /** Lazily construct the seasonal leaf-rustle / mountain-ridge wind branch (0 oscillators). */
  const ensureNatureBranch = () => {
    if (natureBranchReady || disposed || !ctx || !masterGain || !pinkBuffer) return;
    natureBranchReady = true;
    const ac = ctx;
    const src = makeLoopedNoise(ac, pinkBuffer);
    leafFilter = ac.createBiquadFilter();
    leafFilter.type = 'bandpass';
    leafFilter.frequency.value = 840;
    leafFilter.Q.value = 1.1;
    leafGainNode = ac.createGain();
    leafGainNode.gain.value = 0;
    src.connect(leafFilter);
    leafFilter.connect(leafGainNode);
    leafGainNode.connect(masterGain);
  };

  /** Lazily construct the soft summer daytime cicada bed (0 oscillators). */
  const ensureCicadaBranch = () => {
    if (cicadaBranchReady || disposed || !ctx || !masterGain || !whiteBuffer) return;
    cicadaBranchReady = true;
    const ac = ctx;
    const src = makeLoopedNoise(ac, whiteBuffer);
    cicadaFilter = ac.createBiquadFilter();
    cicadaFilter.type = 'bandpass';
    cicadaFilter.frequency.value = 4300;
    cicadaFilter.Q.value = 3.2;
    cicadaGainNode = ac.createGain();
    cicadaGainNode.gain.value = 0;
    src.connect(cicadaFilter);
    cicadaFilter.connect(cicadaGainNode);
    cicadaGainNode.connect(masterGain);
  };

  /** Lazily construct the live rail branch (bogie rumble, aero whoosh, subtle traction hum). */
  const ensureTrainBranch = () => {
    if (trainBranchReady || disposed || !ctx || !masterGain || !pinkBuffer || !whiteBuffer) return;
    trainBranchReady = true;
    const ac = ctx;
    trainPanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const trainOut: AudioNode = trainPanner ?? masterGain;
    if (trainPanner) trainPanner.connect(masterGain);

    const rumbleSrc = makeLoopedNoise(ac, pinkBuffer);
    trainRumbleFilter = ac.createBiquadFilter();
    trainRumbleFilter.type = 'lowpass';
    trainRumbleFilter.frequency.value = 180;
    trainRumbleFilter.Q.value = 0.9;
    trainRumbleGain = ac.createGain();
    trainRumbleGain.gain.value = 0;
    rumbleSrc.connect(trainRumbleFilter);
    trainRumbleFilter.connect(trainRumbleGain);
    trainRumbleGain.connect(trainOut);

    const aeroSrc = makeLoopedNoise(ac, whiteBuffer);
    trainAeroFilter = ac.createBiquadFilter();
    trainAeroFilter.type = 'bandpass';
    trainAeroFilter.frequency.value = 540;
    trainAeroFilter.Q.value = 0.85;
    trainAeroGain = ac.createGain();
    trainAeroGain.gain.value = 0;
    aeroSrc.connect(trainAeroFilter);
    trainAeroFilter.connect(trainAeroGain);
    trainAeroGain.connect(trainOut);

    trainMotorOsc = ac.createOscillator();
    trainMotorOsc.type = 'sine';
    trainMotorOsc.frequency.value = 180;
    trainMotorGain = ac.createGain();
    trainMotorGain.gain.value = 0;
    trainMotorOsc.connect(trainMotorGain);
    trainMotorGain.connect(trainOut);
    trainMotorOsc.start();
  };

  /** Lazily construct the Japanese rail-crossing bell bus (LP air-absorption -> gain -> panner). */
  const ensureCrossingBranch = () => {
    if (crossingBranchReady || disposed || !ctx || !masterGain) return;
    crossingBranchReady = true;
    const ac = ctx;
    crossingPanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const out: AudioNode = crossingPanner ?? masterGain;
    if (crossingPanner) crossingPanner.connect(masterGain);

    crossingGain = ac.createGain();
    crossingGain.gain.value = 0;
    crossingFilter = ac.createBiquadFilter();
    crossingFilter.type = 'lowpass';
    crossingFilter.frequency.value = 2400;
    crossingFilter.Q.value = 0.7;

    crossingFilter.connect(crossingGain);
    crossingGain.connect(out);
  };

  /** Lazily construct the coastal ocean surf / swell + foam wash branch (zero CPU when coastSurfFactor < 0.01). */
  const ensureOceanSurfBranch = () => {
    if (oceanSurfBranchReady || disposed || !ctx || !masterGain || !pinkBuffer || !whiteBuffer) return;
    oceanSurfBranchReady = true;
    const ac = ctx;
    const master = masterGain;

    surfSwellPanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const swellOut: AudioNode = surfSwellPanner ?? master;
    if (surfSwellPanner) surfSwellPanner.connect(master);

    const swellSrc = makeLoopedNoise(ac, pinkBuffer);
    surfSwellFilter = ac.createBiquadFilter();
    surfSwellFilter.type = 'lowpass';
    surfSwellFilter.frequency.value = 240;
    surfSwellFilter.Q.value = 0.85;
    surfSwellGain = ac.createGain();
    surfSwellGain.gain.value = 0;
    swellSrc.connect(surfSwellFilter);
    surfSwellFilter.connect(surfSwellGain);
    surfSwellGain.connect(swellOut);

    surfFoamPanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const foamOut: AudioNode = surfFoamPanner ?? master;
    if (surfFoamPanner) surfFoamPanner.connect(master);

    const foamSrc = makeLoopedNoise(ac, whiteBuffer);
    surfFoamFilter = ac.createBiquadFilter();
    surfFoamFilter.type = 'bandpass';
    surfFoamFilter.frequency.value = 1240;
    surfFoamFilter.Q.value = 1.15;
    surfFoamGain = ac.createGain();
    surfFoamGain.gain.value = 0;
    foamSrc.connect(surfFoamFilter);
    surfFoamFilter.connect(surfFoamGain);
    surfFoamGain.connect(foamOut);
  };

  /** Lazily construct the calm inland lake rippling shimmer branch (Lake Kawaguchi, Lake Biwa). */
  const ensureLakeBranch = () => {
    if (lakeBranchReady || disposed || !ctx || !masterGain || !pinkBuffer) return;
    lakeBranchReady = true;
    const ac = ctx;
    const src = makeLoopedNoise(ac, pinkBuffer);
    lakeFilter = ac.createBiquadFilter();
    lakeFilter.type = 'bandpass';
    lakeFilter.frequency.value = 840;
    lakeFilter.Q.value = 1.65;
    lakeGainNode = ac.createGain();
    lakeGainNode.gain.value = 0;
    src.connect(lakeFilter);
    lakeFilter.connect(lakeGainNode);
    lakeGainNode.connect(masterGain);
  };

  /** Lazily construct the hollow band-pass alpine ridge wind branch (Mt. Fuji & Japanese Alps). */
  const ensureAlpineWindBranch = () => {
    if (alpineWindBranchReady || disposed || !ctx || !masterGain || !pinkBuffer) return;
    alpineWindBranchReady = true;
    const ac = ctx;
    const master = masterGain;
    alpineWindPanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const out: AudioNode = alpineWindPanner ?? master;
    if (alpineWindPanner) alpineWindPanner.connect(master);

    const src = makeLoopedNoise(ac, pinkBuffer);
    alpineWindFilter = ac.createBiquadFilter();
    alpineWindFilter.type = 'bandpass';
    alpineWindFilter.frequency.value = 460;
    alpineWindFilter.Q.value = 2.8;
    alpineWindGain = ac.createGain();
    alpineWindGain.gain.value = 0;
    src.connect(alpineWindFilter);
    alpineWindFilter.connect(alpineWindGain);
    alpineWindGain.connect(out);
  };

  /** Lazily construct the subtle warm airport apron / turbine hum branch (zero CPU when airportFactor < 0.01). */
  const ensureAirportBranch = () => {
    if (airportBranchReady || disposed || !ctx || !masterGain || !pinkBuffer) return;
    airportBranchReady = true;
    const ac = ctx;
    const src = makeLoopedNoise(ac, pinkBuffer);
    airportHumFilter = ac.createBiquadFilter();
    airportHumFilter.type = 'lowpass';
    airportHumFilter.frequency.value = 240;
    airportHumFilter.Q.value = 0.85;
    airportHumGain = ac.createGain();
    airportHumGain.gain.value = 0;
    src.connect(airportHumFilter);
    airportHumFilter.connect(airportHumGain);
    airportHumGain.connect(masterGain);
  };

  /** Lazily construct the airy rising eagle thermal shimmer branch (filtered breeze, 0 oscillators). */
  const ensureEagleThermalBranch = () => {
    if (eagleThermalBranchReady || disposed || !ctx || !masterGain || !whiteBuffer) return;
    eagleThermalBranchReady = true;
    const ac = ctx;
    const eagleOut: AudioNode = eaglePanner ?? masterGain;
    const src = makeLoopedNoise(ac, whiteBuffer);
    eagleThermalFilter = ac.createBiquadFilter();
    eagleThermalFilter.type = 'bandpass';
    eagleThermalFilter.frequency.value = 1080;
    eagleThermalFilter.Q.value = 5.2;
    eagleThermalGain = ac.createGain();
    eagleThermalGain.gain.value = 0;
    src.connect(eagleThermalFilter);
    eagleThermalFilter.connect(eagleThermalGain);
    eagleThermalGain.connect(eagleOut);
  };

  const scheduleGraphHydration = (ac: AudioContext, master: GainNode) => {
    if (hydrationStarted || disposed) return;
    hydrationStarted = true;
    const isCancelled = () => disposed || ctx !== ac;
    const startBuffers = () => {
      hydrateTimer = null;
      if (isCancelled()) return;
      buildNoiseBufferAsync(ac, 5.3, true, isCancelled, (pink) => {
        pinkBuffer = pink;
        buildNoiseBufferAsync(ac, 3.7, false, isCancelled, (white) => {
          whiteBuffer = white;
          wireBaseGraph(ac, master);
        });
      });
    };
    // Defer noise-buffer synthesis past the current click/gesture paint so first tap is instant.
    if (typeof requestAnimationFrame === 'function') {
      hydrateRaf = requestAnimationFrame(() => {
        hydrateRaf = 0;
        if (isCancelled()) return;
        hydrateTimer = setTimeout(startBuffers, 0);
      });
    } else {
      hydrateTimer = setTimeout(startBuffers, 0);
    }
  };

  const buildGraph = (): AudioContext | null => {
    if (disposed) return null;
    if (ctx) return ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      const ac = new Ctor();
      ctx = ac;
      const master = ac.createGain();
      master.gain.value = 0;
      const masterTone = ac.createBiquadFilter();
      masterTone.type = 'lowpass';
      masterTone.frequency.value = 11200;
      masterTone.Q.value = 0.5;
      const limiter = ac.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 16;
      limiter.ratio.value = 4;
      limiter.attack.value = 0.008;
      limiter.release.value = 0.16;
      master.connect(masterTone);
      masterTone.connect(limiter);
      limiter.connect(ac.destination);
      masterGain = master;
      scheduleGraphHydration(ac, master);
      return ac;
    } catch {
      return null;
    }
  };

  const syncMasterState = () => {
    if (!ctx || !masterGain || disposed) return;
    if (suspendTimer !== null) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }
    const target = hidden ? 0 : soundModeGain(mode);
    const now = ctx.currentTime;
    if (target > 0) {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      masterGain.gain.setTargetAtTime(target, now, 0.11);
    } else {
      masterGain.gain.setTargetAtTime(0, now, 0.045);
      suspendTimer = setTimeout(() => {
        suspendTimer = null;
        if (ctx && !disposed && (hidden || mode === 'off') && ctx.state === 'running') {
          void ctx.suspend().catch(() => {});
        }
      }, 220);
    }
  };

  const canAcquireVoice = (priority: 'sfx' | 'ambient', needed = 1) => {
    const limit = priority === 'sfx' ? MAX_ONE_SHOT_VOICES : MAX_ONE_SHOT_VOICES - RESERVED_SFX_VOICES;
    return activeOneShotVoices + needed <= limit;
  };

  const trackVoice = (
    node: OscillatorNode | AudioBufferSourceNode,
    totalDurSec: number,
    onRelease?: () => void,
  ) => {
    activeOneShotVoices++;
    let released = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const release = () => {
      if (released) return;
      released = true;
      activeOneShotVoices = Math.max(0, activeOneShotVoices - 1);
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        voiceTimers.delete(fallbackTimer);
        fallbackTimer = null;
      }
      onRelease?.();
    };
    node.onended = release;
    const ms = Math.max(50, Math.ceil((totalDurSec + 0.12) * 1000));
    fallbackTimer = setTimeout(release, ms);
    voiceTimers.add(fallbackTimer);
  };

  const safeDisconnect = (node: AudioNode | null | undefined) => {
    if (!node) return;
    if (typeof (node as { disconnect?: () => void }).disconnect === 'function') {
      try {
        node.disconnect();
      } catch {
        // Ignore already-disconnected nodes
      }
    }
  };

  /** Allocate a transient stereo panner shared across a wildlife phrase and disconnect it afterward. */
  const makePhrasePanner = (pan: number, lifetimeSec: number): AudioNode => {
    if (!ctx || !masterGain) return masterGain!;
    const p = clamp(Number.isFinite(pan) ? pan : 0, -1, 1);
    if (Math.abs(p) <= 0.01 || typeof ctx.createStereoPanner !== 'function') return masterGain;
    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(p, ctx.currentTime);
    panner.connect(masterGain);
    const cleanupTimer = setTimeout(() => {
      voiceTimers.delete(cleanupTimer);
      safeDisconnect(panner);
    }, Math.max(120, Math.ceil((lifetimeSec + 0.2) * 1000)));
    voiceTimers.add(cleanupTimer);
    return panner;
  };

  /** Helper: play a single warm arcade musical tone (triangle/sine with soft bell envelope). */
  const playTone = (
    freq: number,
    delaySec: number,
    durSec: number,
    gainPeak: number,
    type: OscillatorType = 'triangle',
    endFreq?: number,
    opts?: {
      priority?: 'sfx' | 'ambient';
      dest?: AudioNode;
      pan?: number;
      attackSec?: number;
    },
  ) => {
    if (!canScheduleOneShot() || !ctx || !masterGain) return;
    const priority = opts?.priority ?? 'sfx';
    if (!canAcquireVoice(priority)) return;
    const delay = Math.max(0, delaySec);
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, freq), t0);
    if (endFreq !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + durSec);
    }
    const atk = opts?.attackSec ?? Math.min(0.014, durSec * 0.25);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(Math.max(0.0001, gainPeak), t0 + Math.min(atk, durSec * 0.85));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + durSec);

    let transientPanner: StereoPannerNode | null = null;
    let target: AudioNode = opts?.dest ?? masterGain;
    if (!opts?.dest && opts?.pan !== undefined && Math.abs(opts.pan) > 0.01 && typeof ctx.createStereoPanner === 'function') {
      transientPanner = ctx.createStereoPanner();
      transientPanner.pan.setValueAtTime(clamp(opts.pan, -1, 1), t0);
      transientPanner.connect(masterGain);
      target = transientPanner;
    }

    osc.connect(g);
    g.connect(target);
    trackVoice(osc, delay + durSec + 0.03, () => {
      safeDisconnect(g);
      safeDisconnect(transientPanner);
    });
    osc.start(t0);
    osc.stop(t0 + durSec + 0.03);
  };

  /** Helper: play a shaped filtered noise burst (wingbeat, tire chirp, thunder, servo air, clack). */
  const playNoiseBurst = (opts: {
    pink?: boolean;
    delay?: number;
    dur: number;
    gain: number;
    filterType: BiquadFilterType;
    startFreq: number;
    endFreq: number;
    q?: number;
    attack?: number;
    dest?: AudioNode;
    pan?: number;
    priority?: 'sfx' | 'ambient';
  }) => {
    if (!canScheduleOneShot() || !ctx || !masterGain) return;
    const buf = opts.pink === false ? whiteBuffer : pinkBuffer;
    if (!buf) return;
    const priority = opts.priority ?? 'sfx';
    if (!canAcquireVoice(priority)) return;
    const delay = Math.max(0, opts.delay ?? 0);
    const t0 = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const flt = ctx.createBiquadFilter();
    flt.type = opts.filterType;
    flt.Q.value = opts.q ?? 1.1;
    flt.frequency.setValueAtTime(Math.max(25, opts.startFreq), t0);
    flt.frequency.exponentialRampToValueAtTime(Math.max(25, opts.endFreq), t0 + opts.dur);
    const g = ctx.createGain();
    const atk = opts.attack ?? Math.min(0.025, opts.dur * 0.28);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(Math.max(0.0001, opts.gain), t0 + Math.min(atk, opts.dur * 0.85));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + opts.dur);

    let transientPanner: StereoPannerNode | null = null;
    let target: AudioNode = opts.dest ?? masterGain;
    if (!opts.dest && opts.pan !== undefined && Math.abs(opts.pan) > 0.01 && typeof ctx.createStereoPanner === 'function') {
      transientPanner = ctx.createStereoPanner();
      transientPanner.pan.setValueAtTime(clamp(opts.pan, -1, 1), t0);
      transientPanner.connect(masterGain);
      target = transientPanner;
    }

    src.connect(flt);
    flt.connect(g);
    g.connect(target);
    trackVoice(src, delay + opts.dur + 0.04, () => {
      safeDisconnect(flt);
      safeDisconnect(g);
      safeDisconnect(transientPanner);
    });
    const offset = Math.random() * Math.max(0.1, buf.duration - 0.1);
    src.start(t0, offset);
    src.stop(t0 + opts.dur + 0.04);
  };

  /** Trigger a realistic large-raptor wingbeat downstroke (smooth air displacement + primary feather rush without limiter pumping). */
  const triggerWingbeat = (strength: number, boost: number) => {
    if (!canPlay() || !ctx) return;
    const s = clamp(strength, 0.15, 1);
    const dest = eaglePanner ?? masterGain!;
    const jitter = 0.94 + Math.random() * 0.12;
    // Core wing-surface air rush (low-mid swoosh, balanced so sustained high-speed wind never ducks)
    playNoiseBurst({
      pink: true,
      dur: 0.22 + s * 0.07,
      gain: 0.11 + s * 0.14 + boost * 0.04,
      filterType: 'bandpass',
      startFreq: (170 + boost * 60) * jitter,
      endFreq: (410 + s * 140 + boost * 105) * jitter,
      q: 1.05,
      attack: 0.042,
      dest,
    });
    // Subtle primary-feather tip air shear (crisp organic rustle)
    playNoiseBurst({
      pink: false,
      delay: 0.018,
      dur: 0.11 + s * 0.04,
      gain: 0.018 + s * 0.022 + boost * 0.012,
      filterType: 'bandpass',
      startFreq: (960 + boost * 200) * jitter,
      endFreq: 520 * jitter,
      q: 1.7,
      attack: 0.02,
      dest,
    });
    // Soft low-frequency air-displacement puff beneath the downstroke (gentle attack prevents hard percussive thump)
    playTone((74 + boost * 12) * jitter, 0, 0.12, 0.030 * s, 'sine', 38, { dest, attackSec: 0.016 });
  };

  const triggerThunderRumble = () => {
    playNoiseBurst({
      pink: true,
      delay: 0.08,
      dur: 1.55,
      gain: 0.26,
      filterType: 'lowpass',
      startFreq: 165,
      endFreq: 48,
      q: 0.9,
      attack: 0.14,
      priority: 'sfx',
    });
  };

  const triggerNatureBird = (pan = 0) => {
    if (!canPlay() || !canAcquireVoice('ambient', 2)) return;
    const base = 1650 + Math.random() * 550;
    const dest = makePhrasePanner(pan, 0.24);
    playTone(base, 0, 0.07, 0.022, 'sine', base * 1.22, { priority: 'ambient', dest });
    playTone(base * 1.15, 0.09, 0.08, 0.018, 'sine', base * 0.92, { priority: 'ambient', dest });
  };

  /** Spring iconic Japanese bush warbler ("ホーホケキョ"). */
  const triggerUguisu = (pan = 0) => {
    if (!canPlay() || !canAcquireVoice('ambient', 4)) return;
    const v = 0.97 + Math.random() * 0.06;
    const dest = makePhrasePanner(pan, 1.05);
    // "ホー": 1410 -> 1475 Hz 480 ms gentle breathy swell
    playTone(1410 * v, 0, 0.48, 0.025, 'sine', 1475 * v, { priority: 'ambient', dest, attackSec: 0.14 });
    // 150 ms pause -> crisp 3-note "ホ・ケ・キョ" (1960 -> 2580 -> 1820->2340 Hz)
    playTone(1960 * v, 0.63, 0.075, 0.027, 'sine', undefined, { priority: 'ambient', dest, attackSec: 0.008 });
    playTone(2580 * v, 0.715, 0.085, 0.031, 'sine', undefined, { priority: 'ambient', dest, attackSec: 0.008 });
    playTone(1820 * v, 0.81, 0.145, 0.029, 'sine', 2340 * v, { priority: 'ambient', dest, attackSec: 0.008 });
  };

  /** Spring melodic 2-3 note Mejiro / Shijukara whistle (2500-4100 Hz). */
  const triggerSpringBird = (pan = 0) => {
    if (!canPlay() || !canAcquireVoice('ambient', 3)) return;
    const base = 2550 + Math.random() * 820;
    const dest = makePhrasePanner(pan, 0.42);
    playTone(base, 0, 0.08, 0.020, 'sine', clamp(base * 1.16, 2500, 4100), {
      priority: 'ambient',
      dest,
      attackSec: 0.008,
    });
    playTone(clamp(base * 1.22, 2500, 4100), 0.11, 0.09, 0.019, 'sine', clamp(base * 0.98, 2500, 4100), {
      priority: 'ambient',
      dest,
      attackSec: 0.008,
    });
    if (Math.random() < 0.6) {
      playTone(clamp(base * 1.10, 2500, 4100), 0.23, 0.10, 0.017, 'sine', clamp(base * 1.26, 2500, 4100), {
        priority: 'ambient',
        dest,
        attackSec: 0.008,
      });
    }
  };

  /** Summer daytime minmin-zemi: rhythmic 5-pulse 4150 + 4820 Hz trill series (2 voices). */
  const triggerMinminZemi = (pan = 0) => {
    if (!canPlay() || !ctx || !masterGain || !canAcquireVoice('ambient', 2)) return;
    const t0 = ctx.currentTime;
    const spacing = 0.24;
    const accents = [0.85, 1.0, 1.0, 0.92, 0.72];
    const totalDur = spacing * (accents.length - 1) + 0.26;
    const dest = makePhrasePanner(pan, totalDur + 0.08);

    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    oscA.type = 'sine';
    oscB.type = 'sine';
    oscA.frequency.setValueAtTime(4150, t0);
    oscB.frequency.setValueAtTime(4820, t0);

    const mixB = ctx.createGain();
    mixB.gain.value = 0.48;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t0);

    for (let i = 0; i < accents.length; i++) {
      const pStart = t0 + i * spacing;
      const pDur = i === accents.length - 1 ? 0.24 : 0.17;
      const peak = 0.011 * accents[i];
      oscA.frequency.setValueAtTime(4150, pStart);
      oscA.frequency.exponentialRampToValueAtTime(4020, pStart + pDur);
      oscB.frequency.setValueAtTime(4820, pStart);
      oscB.frequency.exponentialRampToValueAtTime(4670, pStart + pDur);

      env.gain.setValueAtTime(0.0001, pStart);
      env.gain.linearRampToValueAtTime(peak, pStart + 0.032);
      env.gain.exponentialRampToValueAtTime(0.0001, pStart + pDur);
    }

    oscA.connect(env);
    oscB.connect(mixB);
    mixB.connect(env);
    env.connect(dest);

    trackVoice(oscA, totalDur + 0.04, () => safeDisconnect(env));
    trackVoice(oscB, totalDur + 0.04, () => safeDisconnect(mixB));
    oscA.start(t0);
    oscB.start(t0);
    oscA.stop(t0 + totalDur + 0.04);
    oscB.stop(t0 + totalDur + 0.04);
  };

  /** Summer dawn/dusk Kyoto higurashi ("カナカナカナ..."): 8-10 descending resonant pulses (2 voices). */
  const triggerHigurashi = (pan = 0) => {
    if (!canPlay() || !ctx || !masterGain || !canAcquireVoice('ambient', 2)) return;
    const t0 = ctx.currentTime;
    const pulses = 8 + Math.floor(Math.random() * 3); // 8..10 pulses
    const spacing = 0.155;
    const totalDur = pulses * spacing + 0.05;
    const dest = makePhrasePanner(pan, totalDur + 0.08);

    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    oscA.type = 'sine';
    oscB.type = 'sine';
    oscA.frequency.setValueAtTime(3580, t0);
    oscB.frequency.setValueAtTime(4320, t0);

    const harmGain = ctx.createGain();
    harmGain.gain.value = 0.36;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t0);

    for (let i = 0; i < pulses; i++) {
      const frac = i / Math.max(1, pulses - 1);
      const pStart = t0 + i * spacing;
      const fA = lerp(3580, 2980, frac);
      const fB = lerp(4320, 3620, frac);
      const swell = i === 0 ? 0.78 : lerp(1.0, 0.28, frac);
      const peak = 0.015 * swell;

      oscA.frequency.setValueAtTime(fA, pStart);
      oscA.frequency.exponentialRampToValueAtTime(fA * 0.975, pStart + 0.13);
      oscB.frequency.setValueAtTime(fB, pStart);
      oscB.frequency.exponentialRampToValueAtTime(fB * 0.975, pStart + 0.13);

      env.gain.setValueAtTime(0.0001, pStart);
      env.gain.linearRampToValueAtTime(peak, pStart + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0001, pStart + 0.14);
    }

    oscA.connect(env);
    oscB.connect(harmGain);
    harmGain.connect(env);
    env.connect(dest);

    trackVoice(oscA, totalDur + 0.04, () => safeDisconnect(env));
    trackVoice(oscB, totalDur + 0.04, () => safeDisconnect(harmGain));
    oscA.start(t0);
    oscB.start(t0);
    oscA.stop(t0 + totalDur + 0.04);
    oscB.stop(t0 + totalDur + 0.04);
  };

  /** Autumn evening/night suzumushi ("リーン・リーン"): crystal detuned 4180 + 4214 Hz swells (2 voices). */
  const triggerSuzumushi = (pan = 0) => {
    if (!canPlay() || !ctx || !masterGain || !canAcquireVoice('ambient', 2)) return;
    const t0 = ctx.currentTime;
    const swells = Math.random() < 0.55 ? 3 : 2;
    const spacing = 0.42;
    const swellDur = 0.30;
    const totalDur = (swells - 1) * spacing + swellDur + 0.04;
    const dest = makePhrasePanner(pan, totalDur + 0.08);

    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    oscA.type = 'sine';
    oscB.type = 'sine';
    oscA.frequency.setValueAtTime(4180, t0);
    oscB.frequency.setValueAtTime(4214, t0);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t0);
    for (let i = 0; i < swells; i++) {
      const sStart = t0 + i * spacing;
      const peak = 0.0095 * (i === swells - 1 ? 0.8 : 1.0);
      env.gain.setValueAtTime(0.0001, sStart);
      env.gain.linearRampToValueAtTime(peak, sStart + 0.055);
      env.gain.exponentialRampToValueAtTime(0.0001, sStart + swellDur);
    }

    oscA.connect(env);
    oscB.connect(env);
    env.connect(dest);

    trackVoice(oscA, totalDur + 0.04, () => safeDisconnect(env));
    trackVoice(oscB, totalDur + 0.04);
    oscA.start(t0);
    oscB.start(t0);
    oscA.stop(t0 + totalDur + 0.04);
    oscB.stop(t0 + totalDur + 0.04);
  };

  /** Autumn/night koorogi cricket chirps (3680-3920 Hz). */
  const triggerNightCricket = (pan = 0) => {
    if (!canPlay() || !canAcquireVoice('ambient', 3)) return;
    const f = 3680 + Math.random() * 240;
    const dest = makePhrasePanner(pan, 0.25);
    for (let i = 0; i < 3; i++) {
      playTone(f, i * 0.055, 0.036, 0.0085, 'sine', f * 0.99, { priority: 'ambient', dest });
    }
  };

  /** 4-impulse Japanese rail-joint clickety-clack ("ガタンゴトン") for commuter/Randen only. */
  const triggerTrainClack = (clackGain: number, speedMps: number, kind: TrainAudioKind) => {
    if (!canPlay() || !pinkBuffer || kind === 'shinkansen' || clackGain <= 0.002) return;
    if (!canAcquireVoice('ambient', 4)) return;
    const refSpeed = kind === 'randen' ? 8.5 : 15;
    const scale = clamp(refSpeed / Math.max(2, speedMps), 0.45, 2.0);
    const dest = trainPanner ?? masterGain!;
    const impulses: ReadonlyArray<[number, number, number, number]> = [
      [0, 1.0, 480, 220],
      [0.115 * scale, 0.88, 540, 240],
      [0.260 * scale, 0.95, 430, 195],
      [0.375 * scale, 0.82, 470, 210],
    ];
    for (const [delay, weight, startFreq, endFreq] of impulses) {
      playNoiseBurst({
        pink: true,
        delay,
        dur: 0.042,
        gain: clackGain * weight,
        filterType: 'bandpass',
        startFreq,
        endFreq,
        q: 2.2,
        attack: 0.004,
        dest,
        priority: 'ambient',
      });
    }
  };

  /** Japanese rail-crossing bell strike ("カン"): dual-detuned fundamentals + inharmonic partials + striker click. */
  const triggerCrossingStrike = () => {
    if (!canPlay() || !crossingBranchReady || !crossingFilter) return;
    if (!canAcquireVoice('ambient', 5)) return;
    const dest = crossingFilter;
    const basePeak = 0.52;
    playTone(710, 0, 0.26, basePeak, 'triangle', undefined, { priority: 'ambient', dest, attackSec: 0.003 });
    playTone(745, 0, 0.26, 0.44, 'sine', undefined, { priority: 'ambient', dest, attackSec: 0.003 });
    playTone(1485, 0, 0.26, basePeak * 0.26, 'sine', undefined, { priority: 'ambient', dest, attackSec: 0.003 });
    playTone(2290, 0, 0.26, basePeak * 0.11, 'sine', undefined, { priority: 'ambient', dest, attackSec: 0.003 });
    playNoiseBurst({
      pink: false,
      dur: 0.009,
      gain: 0.22,
      filterType: 'bandpass',
      startFreq: 3200,
      endFreq: 2800,
      q: 2.2,
      attack: 0.0015,
      dest,
      priority: 'ambient',
    });
  };

  const triggerCityPulse = () => {
    // Very subtle cozy distant transit/city hum swell when close to ground over town
    playNoiseBurst({
      pink: true,
      dur: 1.15,
      gain: 0.032,
      filterType: 'bandpass',
      startFreq: 210,
      endFreq: 175,
      q: 1.8,
      attack: 0.35,
      priority: 'ambient',
    });
  };

  /** Occasional distant filtered jet spool heard near any of the 11 major Japanese airports. */
  const triggerDistantJetSpool = (weight: number) => {
    if (!canPlay() || !canAcquireVoice('ambient', 2)) return;
    const w = clamp(weight, 0, 1);
    const pan = (Math.random() * 2 - 1) * 0.65;
    playNoiseBurst({
      pink: true,
      dur: 2.6,
      gain: 0.022 * w,
      filterType: 'bandpass',
      startFreq: 240,
      endFreq: 720,
      q: 2.2,
      attack: 0.85,
      pan,
      priority: 'ambient',
    });
    playTone(480, 0.12, 2.2, 0.0042 * w, 'sine', 760, {
      priority: 'ambient',
      pan,
      attackSec: 0.7,
    });
  };

  const triggerWarningPip = (kind: 'stall' | 'gear') => {
    if (kind === 'stall') {
      // Realistic Boeing tactile stick-shaker clatter + crisp flight-deck caution tick
      for (let i = 0; i < 3; i++) {
        playNoiseBurst({
          pink: true,
          delay: i * 0.068,
          dur: 0.042,
          gain: 0.12,
          filterType: 'bandpass',
          startFreq: 195,
          endFreq: 85,
          q: 2.2,
          attack: 0.004,
          priority: 'sfx',
        });
      }
      playTone(880, 0, 0.06, 0.04, 'sine', undefined, { priority: 'sfx', attackSec: 0.004 });
    } else {
      // Authentic Boeing 800 Hz landing-gear configuration warning horn
      playTone(800, 0, 0.11, 0.052, 'sine', undefined, { priority: 'sfx', attackSec: 0.004 });
      playTone(800, 0.15, 0.11, 0.052, 'sine', undefined, { priority: 'sfx', attackSec: 0.004 });
    }
  };

  const playChimeNow = (kind: 'flight-enter' | 'eagle' | 'airliner' | 'itami' | 'takeoff' | 'stopped') => {
    if (!canScheduleOneShot()) return;
    if (kind === 'itami' || kind === 'airliner') {
      // Authentic Boeing 787 pure sine cabin hi-lo chime (D5 -> B4 with subtle harmonic bell shimmer)
      playTone(587.33, 0.0, 0.42, 0.085, 'sine', undefined, { attackSec: 0.006 });
      playTone(1174.66, 0.0, 0.22, 0.016, 'sine', undefined, { attackSec: 0.005 });
      playTone(493.88, 0.22, 0.56, 0.092, 'sine', undefined, { attackSec: 0.006 });
      playTone(987.77, 0.22, 0.28, 0.016, 'sine', undefined, { attackSec: 0.005 });
    } else if (kind === 'flight-enter' || kind === 'eagle') {
      // Natural open-air wind rush + single subtle harmonic air cue (preserves 1-oscillator contract)
      playNoiseBurst({
        pink: true,
        dur: 0.28,
        gain: 0.17,
        filterType: 'bandpass',
        startFreq: 210,
        endFreq: 640,
        q: 1.05,
        attack: 0.05,
      });
      playTone(392.0, 0.02, 0.14, 0.028, 'sine', 440.0, { attackSec: 0.015 });
    } else if (kind === 'takeoff') {
      // Clean single cabin seatbelt / takeoff chime (pure sine bell)
      playTone(587.33, 0, 0.34, 0.068, 'sine', undefined, { attackSec: 0.006 });
    } else if (kind === 'stopped') {
      // Clean cabin arrival seatbelt-off ding (pure sine bell)
      playTone(523.25, 0, 0.38, 0.065, 'sine', undefined, { attackSec: 0.006 });
    }
  };

  return {
    get mode() {
      return mode;
    },
    get ready() {
      return ctx !== null && ctx.state === 'running';
    },
    setMode(nextMode: SoundMode) {
      const parsed = parseSoundMode(nextMode);
      mode = parsed;
      if (parsed === 'off') {
        pendingChime = null;
        clearScheduledEventTimers();
      } else {
        buildGraph();
      }
      syncMasterState();
    },
    unlock() {
      if (disposed || mode === 'off') return;
      if (ctx) {
        if (ctx.state === 'suspended' && !hidden) {
          void ctx.resume().catch(() => {});
        }
        syncMasterState();
        return;
      }
      // Defer `new AudioContext()` past the current click/gesture frame paint (still inside the
      // browser's transient user-activation window) because Chromium's AudioContext constructor can
      // block the main thread 300-600 ms on cold audio-device IPC and freeze a button tap.
      if (unlockScheduled) return;
      unlockScheduled = true;
      const runUnlock = () => {
        unlockTimer = null;
        unlockScheduled = false;
        if (disposed || mode === 'off') return;
        const ac = buildGraph();
        if (!ac) return;
        if (ac.state === 'suspended' && !hidden) {
          void ac.resume().catch(() => {});
        }
        syncMasterState();
        const chime = pendingChime;
        pendingChime = null;
        if (chime) playChimeNow(chime);
      };
      if (typeof requestAnimationFrame === 'function') {
        unlockRaf = requestAnimationFrame(() => {
          unlockRaf = 0;
          if (disposed || mode === 'off') {
            unlockScheduled = false;
            return;
          }
          unlockTimer = setTimeout(runUnlock, 0);
        });
      } else {
        unlockTimer = setTimeout(runUnlock, 0);
      }
    },
    setHidden(nextHidden: boolean) {
      hidden = Boolean(nextHidden);
      syncMasterState();
    },
    update(frame: HeroAudioFrame) {
      if (!canPlay() || !ctx) {
        prevFlapPhase = frame.eagle ? frame.eagle.flapPhase : NaN;
        prevStormFlash = frame.stormFlash;
        return;
      }
      const now = ctx.currentTime;
      const tau = 0.075;
      const dtClamped = Math.max(0, Math.min(0.1, Number.isFinite(frame.dt) ? frame.dt : 0.016));
      leafGustPhase += dtClamped;
      surfWavePhase += dtClamped;

      const latDeg = frame.latDeg ?? DEFAULT_KYOTO_LAT_DEG;
      const groundY = frame.groundY ?? DEFAULT_KYOTO_GROUND_Y;
      const hasSeasons = frame.seasons !== undefined;
      let effectiveFreshGreen = 0;
      if (hasSeasons && frame.seasons) {
        const rawSum =
          clamp(frame.seasons.spring, 0, 1) +
          clamp(frame.seasons.summer, 0, 1) +
          clamp(frame.seasons.autumn, 0, 1) +
          clamp(frame.seasons.winter, 0, 1);
        const rawFresh = frame.seasons.freshGreen !== undefined ? clamp(frame.seasons.freshGreen, 0, 1) : 0;
        effectiveFreshGreen = rawFresh > 0 ? rawFresh : rawSum <= 1e-4 ? 1 : 0;
        adjustSeasonsForLocation(frame.seasons, latDeg, groundY, adjustedSeasonsScratch);
      }

      // 1. Ambience (city hum, sky breeze, rain/snow, coastal surf, lake shimmer, alpine wind, airport apron)
      _ambientInputScratch.aglM = frame.aglM;
      _ambientInputScratch.nightFactor = frame.nightFactor;
      _ambientInputScratch.rainIntensity = frame.rainIntensity;
      _ambientInputScratch.snowIntensity = frame.snowIntensity;
      _ambientInputScratch.urbanFactor = frame.urbanFactor;
      _ambientInputScratch.flying = frame.flying;
      _ambientInputScratch.vehicle = frame.vehicle;
      _ambientInputScratch.forestFactor = frame.forestFactor;
      _ambientInputScratch.mountainFactor = frame.mountainFactor;
      _ambientInputScratch.waterFactor = frame.waterFactor;
      _ambientInputScratch.oceanFactor = frame.oceanFactor;
      _ambientInputScratch.coastSurfFactor = frame.coastSurfFactor;
      _ambientInputScratch.lakeFactor = frame.lakeFactor;
      _ambientInputScratch.alpineWindFactor = frame.alpineWindFactor;
      _ambientInputScratch.airportFactor = frame.airportFactor;
      _ambientInputScratch.groundY = groundY;
      _ambientInputScratch.latDeg = latDeg;
      _ambientInputScratch.airlinerCockpit =
        frame.flying && frame.vehicle === 'airliner' && frame.airliner?.cameraMode === 'cockpit';
      _ambientInputScratch.roadProximity = frame.roadProximity;
      _ambientInputScratch.winterFactor = hasSeasons ? adjustedSeasonsScratch.winter : undefined;
      _ambientInputScratch.freshGreenFactor = effectiveFreshGreen;
      const amb = computeAmbientAudioParams(_ambientInputScratch, _ambientParamsScratch);
      cityGain?.gain.setTargetAtTime(amb.cityGain, now, 0.14);
      cityFilter?.frequency.setTargetAtTime(amb.cityCutoff, now, 0.16);
      breezeGain?.gain.setTargetAtTime(amb.breezeGain, now, 0.14);
      breezeFilter?.frequency.setTargetAtTime(amb.breezeFreq, now, 0.16);
      if (amb.rainGain > 0.001) ensureRainBranch();
      rainGain?.gain.setTargetAtTime(amb.rainGain, now, 0.12);
      rainFilter?.frequency.setTargetAtTime(amb.rainFreq, now, 0.14);

      // 1a-i. Dedicated coastal ocean surf / swell (0.11–0.15 Hz organic wave roll + delayed foam wash + stereo spread)
      const surfSwellBase = amb.surfSwellGain ?? 0;
      const surfFoamBase = amb.surfFoamGain ?? 0;
      if (surfSwellBase > 0.001 || surfFoamBase > 0.001) ensureOceanSurfBranch();
      if (oceanSurfBranchReady) {
        const waveA = 0.5 + 0.5 * Math.sin(surfWavePhase * (Math.PI * 2 * 0.128));
        const waveB = 0.5 + 0.5 * Math.sin(surfWavePhase * (Math.PI * 2 * 0.146) + 1.9);
        const swellEnv = 0.42 + 0.42 * waveA + 0.16 * waveB;
        const foamCrest = 0.5 + 0.5 * Math.sin(surfWavePhase * (Math.PI * 2 * 0.128) - 0.85);
        const foamEnv = foamCrest * foamCrest * (0.65 + 0.35 * waveB);
        surfSwellGain?.gain.setTargetAtTime(clamp(surfSwellBase * swellEnv, 0, 0.11), now, 0.18);
        surfSwellFilter?.frequency.setTargetAtTime(
          clamp((amb.surfSwellFreq ?? 240) * (0.82 + 0.32 * waveA), 130, 420),
          now,
          0.20,
        );
        surfSwellPanner?.pan.setTargetAtTime(0.24 * Math.sin(surfWavePhase * 0.27), now, 0.22);
        surfFoamGain?.gain.setTargetAtTime(clamp(surfFoamBase * foamEnv, 0, 0.058), now, 0.15);
        surfFoamFilter?.frequency.setTargetAtTime(
          clamp((amb.surfFoamFreq ?? 1240) * (0.88 + 0.24 * foamCrest), 760, 1950),
          now,
          0.16,
        );
        surfFoamPanner?.pan.setTargetAtTime(-0.32 * Math.sin(surfWavePhase * 0.27 + 0.9), now, 0.22);
      }

      // 1a-ii. Calm inland lake shimmering water (Lake Kawaguchi, Lake Biwa)
      const lakeBase = amb.lakeShimmerGain ?? 0;
      if (lakeBase > 0.001) ensureLakeBranch();
      if (lakeBranchReady) {
        const ripple = 0.82 + 0.18 * Math.sin(leafGustPhase * 0.61 + 0.7);
        lakeGainNode?.gain.setTargetAtTime(clamp(lakeBase * ripple, 0, 0.042), now, 0.18);
        lakeFilter?.frequency.setTargetAtTime(
          clamp((amb.lakeShimmerFreq ?? 840) * (0.93 + 0.14 * Math.sin(leafGustPhase * 0.37)), 520, 1380),
          now,
          0.20,
        );
      }

      // 1a-iii. High-altitude hollow band-pass alpine ridge wind (Mt. Fuji & Japanese Alps)
      const alpineBase = amb.alpineWindGain ?? 0;
      if (alpineBase > 0.001) ensureAlpineWindBranch();
      if (alpineWindBranchReady) {
        const ridgeGust = 0.68 + 0.22 * Math.sin(leafGustPhase * 0.31) + 0.10 * Math.sin(leafGustPhase * 0.89 + 2.1);
        const ridgeFreqMod = 0.88 + 0.24 * (0.5 + 0.5 * Math.sin(leafGustPhase * 0.31 - 0.4));
        alpineWindGain?.gain.setTargetAtTime(clamp(alpineBase * ridgeGust, 0, 0.12), now, 0.18);
        alpineWindFilter?.frequency.setTargetAtTime(
          clamp((amb.alpineWindFreq ?? 460) * ridgeFreqMod, 280, 780),
          now,
          0.20,
        );
        alpineWindFilter?.Q.setTargetAtTime(amb.alpineWindQ ?? 2.8, now, 0.25);
        alpineWindPanner?.pan.setTargetAtTime(0.28 * Math.sin(leafGustPhase * 0.23 + 0.5), now, 0.24);
      }

      // 1a-iv. Airport apron / distant turbine ambience (lazy-built, zero CPU away from all 11 airports)
      const airportHumBase = amb.airportHumGain ?? 0;
      if (airportHumBase > 0.001) ensureAirportBranch();
      if (airportBranchReady) {
        const apronPulse = 0.92 + 0.08 * Math.sin(leafGustPhase * 0.38);
        airportHumGain?.gain.setTargetAtTime(clamp(airportHumBase * apronPulse, 0, 0.068), now, 0.18);
        airportHumFilter?.frequency.setTargetAtTime(amb.airportHumCutoff ?? 240, now, 0.20);
      }
      const airportJetWeight = amb.airportJetWeight ?? 0;
      if (airportJetWeight > 0.15 && now >= nextAirportJetAt) {
        if (nextAirportJetAt > 0) {
          triggerDistantJetSpool(airportJetWeight);
        }
        nextAirportJetAt = now + (11.0 + Math.random() * 11.0) / clamp(0.65 + airportJetWeight * 0.55, 0.65, 1.2);
      }

      if (frame.stormFlash > 0.35 && prevStormFlash <= 0.35) {
        triggerThunderRumble();
      }
      prevStormFlash = frame.stormFlash;

      // 1b. Seasonal foliage wind, cicada chorus, and 4-season nationwide wildlife
      const sunAltDeg =
        frame.sunAltDeg ?? (1 - clamp(frame.nightFactor, 0, 1)) * 35 - clamp(frame.nightFactor, 0, 1) * 15;
      const clockHour = frame.clockHour ?? (frame.nightFactor > 0.5 ? 22 : 12);
      _seasonalInputScratch.aglM = frame.aglM;
      _seasonalInputScratch.nightFactor = frame.nightFactor;
      _seasonalInputScratch.sunAltDeg = sunAltDeg;
      _seasonalInputScratch.clockHour = clockHour;
      _seasonalInputScratch.rainIntensity = frame.rainIntensity;
      _seasonalInputScratch.snowIntensity = frame.snowIntensity;
      _seasonalInputScratch.forestFactor = frame.forestFactor ?? 0;
      _seasonalInputScratch.mountainFactor = frame.mountainFactor ?? 0;
      _seasonalInputScratch.urbanFactor = frame.urbanFactor;
      _seasonalInputScratch.flying = frame.flying;
      _seasonalInputScratch.vehicle = frame.vehicle;
      _seasonalInputScratch.spring = frame.seasons?.spring ?? 0;
      _seasonalInputScratch.summer = frame.seasons?.summer ?? 0;
      _seasonalInputScratch.autumn = frame.seasons?.autumn ?? 0;
      _seasonalInputScratch.winter = frame.seasons?.winter ?? 0;
      _seasonalInputScratch.freshGreen = effectiveFreshGreen;
      _seasonalInputScratch.groundY = groundY;
      _seasonalInputScratch.latDeg = latDeg;
      const seasonal = computeSeasonalAudioParams(_seasonalInputScratch, _seasonalParamsScratch);

      if (seasonal.leafGain > 0.002) ensureNatureBranch();
      if (natureBranchReady) {
        const gust = 0.78 + 0.16 * Math.sin(leafGustPhase * 0.43) + 0.06 * Math.sin(leafGustPhase * 1.17 + 1.3);
        const gustFreq = 0.92 + 0.12 * Math.sin(leafGustPhase * 0.43 - 0.35);
        leafGainNode?.gain.setTargetAtTime(clamp(seasonal.leafGain * gust, 0, 0.065), now, 0.18);
        leafFilter?.frequency.setTargetAtTime(clamp(seasonal.leafCutoff * gustFreq, 460, 1650), now, 0.20);
        leafFilter?.Q.setTargetAtTime(seasonal.leafQ, now, 0.25);
      }

      if (seasonal.cicadaBedGain > 0.0015) ensureCicadaBranch();
      if (cicadaBranchReady) {
        const shimmer = 0.90 + 0.10 * Math.sin(leafGustPhase * 0.71);
        cicadaGainNode?.gain.setTargetAtTime(clamp(seasonal.cicadaBedGain * shimmer, 0, 0.026), now, 0.22);
      }

      if (hasSeasons) {
        const birdSum = seasonal.uguisuWeight + seasonal.springBirdWeight;
        if (birdSum > 0.12 && now >= nextChirpAt) {
          if (nextChirpAt > 0) {
            const pan = (Math.random() * 2 - 1) * 0.68;
            if (Math.random() < seasonal.uguisuWeight / birdSum) {
              triggerUguisu(pan);
            } else {
              triggerSpringBird(pan);
            }
          }
          nextChirpAt = now + (4.2 + Math.random() * 5.8) / clamp(0.6 + birdSum * 0.6, 0.6, 1.3);
        }

        if (seasonal.higurashiWeight > 0.15 && now >= nextCicadaAt) {
          if (nextCicadaAt > 0) {
            triggerHigurashi((Math.random() * 2 - 1) * 0.72);
          }
          nextCicadaAt = now + (3.6 + Math.random() * 4.8) / clamp(0.65 + seasonal.higurashiWeight * 0.55, 0.65, 1.3);
        } else if (seasonal.dayCicadaWeight > 0.18 && now >= nextCicadaAt) {
          if (nextCicadaAt > 0) {
            triggerMinminZemi((Math.random() * 2 - 1) * 0.72);
          }
          nextCicadaAt = now + (4.5 + Math.random() * 5.5) / clamp(0.65 + seasonal.dayCicadaWeight * 0.55, 0.65, 1.3);
        }

        if (seasonal.autumnInsectWeight > 0.15 && now >= nextCricketAt) {
          if (nextCricketAt > 0) {
            const pan = (Math.random() * 2 - 1) * 0.7;
            if (Math.random() < 0.62) triggerSuzumushi(pan);
            else triggerNightCricket(pan);
          }
          nextCricketAt = now + (2.8 + Math.random() * 4.2) / clamp(0.7 + seasonal.autumnInsectWeight * 0.5, 0.7, 1.25);
        } else if (seasonal.winterHush < 0.35 && amb.nightCricketFactor > 0.35 && now >= nextCricketAt) {
          if (nextCricketAt > 0) triggerNightCricket((Math.random() * 2 - 1) * 0.65);
          nextCricketAt = now + 3.2 + Math.random() * 4.8;
        }
      } else {
        if (amb.natureFactor > 0.25 && now >= nextChirpAt) {
          if (nextChirpAt > 0) triggerNatureBird();
          nextChirpAt = now + 4.5 + Math.random() * 6.5;
        }
        if (amb.nightCricketFactor > 0.35 && now >= nextCricketAt) {
          if (nextCricketAt > 0) triggerNightCricket();
          nextCricketAt = now + 2.8 + Math.random() * 4.5;
        }
      }

      // 1c. Passing traffic swoosh (replaces ungrounded city pulse when carPass/roadProximity supplied)
      if (frame.carPass !== undefined) {
        const carStrength = clamp(frame.carPass.strength, 0, 1);
        const carSpeedNorm = smooth01(Math.max(0, frame.carPass.speedMps), 3, 28);
        const carFlightDuck = frame.flying ? (frame.vehicle === 'airliner' ? 0.25 : 0.5) : 1.0;
        const targetCarGain = clamp(carStrength * (0.032 + 0.043 * carSpeedNorm) * carFlightDuck, 0, 0.075);
        const baseCarFreq = lerp(240, 780, clamp(0.25 * carStrength + 0.75 * carSpeedNorm, 0, 1));
        const targetCarFreq = clamp(baseCarFreq * (frame.carPass.isBus ? 0.72 : 1.0), 170, 780);
        const targetCarPan = clamp(frame.carPass.pan, -1, 1);
        if (targetCarGain > 0.001) ensureTrafficBranch();
        if (trafficBranchReady) {
          carGain?.gain.setTargetAtTime(targetCarGain, now, 0.065);
          carFilter?.frequency.setTargetAtTime(targetCarFreq, now, 0.07);
          carPanner?.pan.setTargetAtTime(targetCarPan, now, 0.06);
        }
      } else {
        if (trafficBranchReady) {
          carGain?.gain.setTargetAtTime(0, now, 0.09);
        }
        if (frame.roadProximity === undefined && !frame.flying && amb.cityGain > 0.035 && now >= nextCityPulseAt) {
          if (nextCityPulseAt > 0) triggerCityPulse();
          nextCityPulseAt = now + 7.5 + Math.random() * 8.0;
        }
      }

      // 1d. Live train soundscape (lazy branch + commuter/Randen clickety-clack)
      let tp: TrainAudioParams | null = null;
      if (frame.train) {
        _trainInputScratch.presence = frame.train.presence;
        _trainInputScratch.distM = frame.train.distM;
        _trainInputScratch.speedMps = frame.train.speedMps;
        _trainInputScratch.pan = frame.train.pan;
        _trainInputScratch.kind = frame.train.kind;
        _trainInputScratch.elevated = frame.train.elevated;
        _trainInputScratch.radialVel = frame.train.radialVel;
        _trainInputScratch.flying = frame.flying;
        _trainInputScratch.vehicle = frame.vehicle;
        tp = computeTrainAudioParams(_trainInputScratch, _trainParamsScratch);
      }
      if (tp && (tp.rumbleGain > 0.001 || tp.aeroGain > 0.001 || tp.motorGain > 0.001)) {
        ensureTrainBranch();
        if (trainBranchReady) {
          trainRumbleGain?.gain.setTargetAtTime(tp.rumbleGain, now, 0.08);
          trainRumbleFilter?.frequency.setTargetAtTime(Math.max(40, tp.rumbleCutoff), now, 0.09);
          trainRumbleFilter?.Q.setTargetAtTime(Math.max(0.5, tp.rumbleQ), now, 0.12);
          trainAeroGain?.gain.setTargetAtTime(tp.aeroGain, now, 0.07);
          trainAeroFilter?.frequency.setTargetAtTime(Math.max(120, tp.aeroFreq), now, 0.07);
          trainMotorGain?.gain.setTargetAtTime(tp.motorGain, now, 0.08);
          if (tp.motorFreq > 0) {
            trainMotorOsc?.frequency.setTargetAtTime(Math.max(40, tp.motorFreq), now, 0.07);
          }
          trainPanner?.pan.setTargetAtTime(tp.pan, now, 0.06);
        }
        if (frame.train && tp.clackGain > 0.002 && tp.clackIntervalSec > 0) {
          if (now >= nextTrainClackAt) {
            triggerTrainClack(tp.clackGain, frame.train.speedMps, frame.train.kind);
            nextTrainClackAt = now + tp.clackIntervalSec;
          }
        }
      } else {
        if (trainBranchReady) {
          trainRumbleGain?.gain.setTargetAtTime(0, now, 0.09);
          trainAeroGain?.gain.setTargetAtTime(0, now, 0.08);
          trainMotorGain?.gain.setTargetAtTime(0, now, 0.08);
        }
      }

      // 1e. Japanese rail-crossing bell ("カンカンカン") — strictly silent when inactive
      let cp: Readonly<CrossingAudioParams> = INACTIVE_CROSSING_PARAMS;
      if (frame.crossing) {
        _crossingInputScratch.active = frame.crossing.active;
        _crossingInputScratch.intensity = frame.crossing.intensity;
        _crossingInputScratch.distM = frame.crossing.distM;
        _crossingInputScratch.pan = frame.crossing.pan;
        _crossingInputScratch.isTram = frame.crossing.isTram;
        _crossingInputScratch.flying = frame.flying;
        _crossingInputScratch.vehicle = frame.vehicle;
        cp = computeCrossingAudioParams(_crossingInputScratch, _crossingParamsScratch);
      }
      if (cp.active) {
        ensureCrossingBranch();
        if (crossingBranchReady) {
          crossingFilter?.frequency.setTargetAtTime(cp.cutoffHz, now, 0.06);
          crossingGain?.gain.setTargetAtTime(cp.bellGain, now, 0.03);
          crossingPanner?.pan.setTargetAtTime(cp.pan, now, 0.06);
          if (now >= nextCrossingBellAt) {
            triggerCrossingStrike();
            nextCrossingBellAt = now + cp.strikeIntervalSec;
          }
        }
      } else {
        if (crossingBranchReady) {
          crossingGain?.gain.setTargetAtTime(0, now, 0.015);
        }
      }

      // 2. Eagle Flight
      const eagleActive = frame.flying && frame.vehicle === 'eagle' && Boolean(frame.eagle);
      if (!eagleActive && scheduledEventTimers.size > 0) {
        clearScheduledEventTimers();
      }
      if (eagleActive && frame.eagle) {
        _eagleInputScratch.active = true;
        _eagleInputScratch.phase = frame.eagle.phase;
        _eagleInputScratch.speed = frame.eagle.speed;
        _eagleInputScratch.vy = frame.eagle.vy;
        _eagleInputScratch.bankDeg = frame.eagle.bankDeg;
        _eagleInputScratch.boostBlend = frame.eagle.boostBlend;
        _eagleInputScratch.diveTuck = frame.eagle.diveTuck;
        _eagleInputScratch.spreadBrake = frame.eagle.spreadBrake;
        _eagleInputScratch.thermalLift = frame.eagle.thermalLift;
        _eagleInputScratch.cloudVeil = frame.eagle.cloudVeil;
        _eagleInputScratch.gLoad = frame.eagle.gLoad;
      } else {
        _eagleInputScratch.active = false;
        _eagleInputScratch.phase = 'flying';
        _eagleInputScratch.speed = 0;
        _eagleInputScratch.vy = 0;
        _eagleInputScratch.bankDeg = 0;
        _eagleInputScratch.boostBlend = 0;
        _eagleInputScratch.diveTuck = 0;
        _eagleInputScratch.spreadBrake = 0;
        _eagleInputScratch.thermalLift = 0;
        _eagleInputScratch.cloudVeil = 0;
        _eagleInputScratch.gLoad = undefined;
      }
      const ep = computeEagleAudioParams(_eagleInputScratch, _eagleParamsScratch);
      // Ultra-gentle incommensurate airflow modulation keeps continuous high-speed rushing wind organic without drops
      const eagleAirMod =
        1 + 0.032 * Math.sin(leafGustPhase * 0.67) + 0.020 * Math.sin(leafGustPhase * 1.73 + 1.1);
      const eagleFreqMod = 1 + 0.024 * Math.sin(leafGustPhase * 0.51 + 0.4);
      eagleWindGain?.gain.setTargetAtTime(clamp(ep.windGain * eagleAirMod, 0, 0.39), now, tau);
      eagleWindFilter?.frequency.setTargetAtTime(clamp(ep.windFreq * eagleFreqMod, 180, 2200), now, tau);
      eagleDiveGain?.gain.setTargetAtTime(clamp(ep.diveGain * eagleAirMod, 0, 0.23), now, tau);
      eagleDiveFilter?.frequency.setTargetAtTime(clamp(ep.diveFreq * eagleFreqMod, 500, 2300), now, tau);
      eagleDiveFilter?.Q.setTargetAtTime(ep.diveQ, now, tau);
      if (ep.thermalGain > 0.001) ensureEagleThermalBranch();
      if (eagleThermalBranchReady) {
        const thermalShimmer = 0.88 + 0.12 * Math.sin(leafGustPhase * 1.9);
        const thermalFreqSweep = 1 + 0.06 * Math.sin(leafGustPhase * 1.35 + 0.7);
        eagleThermalGain?.gain.setTargetAtTime(clamp(ep.thermalGain * thermalShimmer, 0, 0.055), now, 0.11);
        if (ep.thermalFreq > 0) {
          eagleThermalFilter?.frequency.setTargetAtTime(clamp(ep.thermalFreq * thermalFreqSweep, 620, 1950), now, 0.12);
        }
      }
      eaglePanner?.pan.setTargetAtTime(ep.pan, now, 0.08);

      if (eagleActive && frame.eagle) {
        if (
          Number.isFinite(prevFlapPhase) &&
          detectWingbeatCrossing(prevFlapPhase, frame.eagle.flapPhase, frame.eagle.flapAmp)
        ) {
          triggerWingbeat(frame.eagle.flapAmp, frame.eagle.boostBlend);
        }
        prevFlapPhase = frame.eagle.flapPhase;
      } else {
        prevFlapPhase = NaN;
      }

      // 3. Airliner Flight (lazily wired only when flying the Boeing 787)
      const planeActive = frame.flying && frame.vehicle === 'airliner' && Boolean(frame.airliner);
      if (planeActive) ensureAirlinerBranch();
      if (airlinerBranchReady) {
        if (planeActive && frame.airliner) {
          _airlinerInputScratch.active = true;
          _airlinerInputScratch.phase = frame.airliner.phase;
          _airlinerInputScratch.speed = frame.airliner.speed;
          _airlinerInputScratch.engineN1 = frame.airliner.engineN1;
          _airlinerInputScratch.bankDeg = frame.airliner.bankDeg;
          _airlinerInputScratch.spoilers = frame.airliner.spoilers;
          _airlinerInputScratch.reverser = frame.airliner.reverser;
          _airlinerInputScratch.cameraMode = frame.airliner.cameraMode;
          _airlinerInputScratch.cloudVeil = frame.airliner.cloudVeil;
          _airlinerInputScratch.gearDeploy = frame.airliner.gearDeploy;
          _airlinerInputScratch.gLoad = frame.airliner.gLoad;
          _airlinerInputScratch.observerDistM = frame.airliner.observerDistM;
          _airlinerInputScratch.radialVelMps = frame.airliner.radialVelMps;
          _airlinerInputScratch.exhaustCone = frame.airliner.exhaustCone;
          _airlinerInputScratch.rolloutRumble = frame.airliner.rolloutRumble;
          _airlinerInputScratch.replaySpeed = frame.airliner.replaySpeed;
          _airlinerInputScratch.windTurbulence = frame.airliner.windTurbulence;
        } else {
          _airlinerInputScratch.active = false;
          _airlinerInputScratch.phase = 'flying';
          _airlinerInputScratch.speed = 0;
          _airlinerInputScratch.engineN1 = 0;
          _airlinerInputScratch.bankDeg = 0;
          _airlinerInputScratch.spoilers = 0;
          _airlinerInputScratch.reverser = 0;
          _airlinerInputScratch.cameraMode = 'chase';
          _airlinerInputScratch.cloudVeil = 0;
          _airlinerInputScratch.gearDeploy = undefined;
          _airlinerInputScratch.gLoad = undefined;
          _airlinerInputScratch.observerDistM = undefined;
          _airlinerInputScratch.radialVelMps = undefined;
          _airlinerInputScratch.exhaustCone = undefined;
          _airlinerInputScratch.rolloutRumble = undefined;
          _airlinerInputScratch.replaySpeed = undefined;
          _airlinerInputScratch.windTurbulence = undefined;
        }
        const ap = computeAirlinerAudioParams(_airlinerInputScratch, _airlinerParamsScratch);
        // Subtle organic exhaust-plume & airflow turbulence modulation so continuous jet roar breathes naturally
        const jetTurb =
          1 +
          0.055 * Math.sin(leafGustPhase * 2.13) +
          0.035 * Math.sin(leafGustPhase * 5.47 + 1.4);
        const aeroTurb =
          1 +
          0.045 * Math.sin(leafGustPhase * 3.21 + 0.6) +
          0.025 * Math.sin(leafGustPhase * 7.89 + 2.3);
        planeHumOscA?.frequency.setTargetAtTime(ap.humFreq, now, tau);
        planeHumOscB?.frequency.setTargetAtTime(ap.humFreq * 1.019, now, tau);
        planeHumOscC?.frequency.setTargetAtTime(Math.max(20, ap.humFreq * 0.5), now, tau);
        planeHumFilter?.frequency.setTargetAtTime(ap.humCutoff, now, tau);
        planeHumGain?.gain.setTargetAtTime(ap.humGain, now, tau);
        planeWhineOsc?.frequency.setTargetAtTime(ap.whineFreq, now, tau);
        planeWhineFilter?.frequency.setTargetAtTime(ap.whineFreq, now, tau);
        planeWhineGain?.gain.setTargetAtTime(ap.whineGain, now, tau);
        planeSubJetFilterA?.frequency.setTargetAtTime(ap.subJetFreq, now, tau);
        planeSubJetFilterB?.frequency.setTargetAtTime(ap.subJetFreq, now, tau);
        planeSubJetGain?.gain.setTargetAtTime(clamp(ap.subJetGain * jetTurb, 0, 0.36), now, tau);
        planeJetFilter?.frequency.setTargetAtTime(ap.jetFreq, now, tau);
        planeJetGain?.gain.setTargetAtTime(clamp(ap.jetGain * jetTurb, 0, 0.24), now, tau);
        planeCrackleFilter?.frequency.setTargetAtTime(ap.crackleFreq, now, tau);
        planeCrackleGain?.gain.setTargetAtTime(clamp(ap.crackleGain * jetTurb, 0, 0.13), now, tau);
        planeAirFilter?.frequency.setTargetAtTime(ap.airFreq, now, tau);
        planeAirGain?.gain.setTargetAtTime(clamp(ap.airGain * aeroTurb, 0, 0.28), now, tau);
        planeHissFilter?.frequency.setTargetAtTime(ap.hissFreq, now, tau);
        planeHissGain?.gain.setTargetAtTime(clamp(ap.hissGain * aeroTurb, 0, 0.072), now, tau);
        planeBrakeFilter?.frequency.setTargetAtTime(ap.brakeFreq, now, tau);
        planeBrakeFilter?.Q.setTargetAtTime(ap.brakeQ, now, tau);
        planeBrakeGain?.gain.setTargetAtTime(clamp(ap.brakeGain * aeroTurb, 0, 0.28), now, tau);
        planeCabinPackFilter?.frequency.setTargetAtTime(ap.cabinPackFreq, now, tau);
        planeCabinPackGain?.gain.setTargetAtTime(ap.cabinPackGain, now, tau);
        planePanner?.pan.setTargetAtTime(ap.pan, now, 0.08);

        // Rhythmic concrete runway expansion-joint bogie thumps during takeoff roll & rollout
        if (ap.runwayJointGain > 0.002 && ap.runwayJointIntervalSec > 0) {
          if (now >= nextRunwayJointAt) {
            nextRunwayJointAt = now + ap.runwayJointIntervalSec;
            if (canScheduleOneShot() && masterGain) {
              playNoiseBurst({
                pink: true,
                dur: 0.048,
                gain: ap.runwayJointGain,
                filterType: 'lowpass',
                startFreq: 118,
                endFreq: 46,
                q: 1.15,
                attack: 0.004,
                dest: planePanner ?? masterGain,
                priority: 'sfx',
              });
            }
          }
        } else {
          nextRunwayJointAt = 0;
        }
      }

      if (planeActive && frame.airliner && now >= nextWarnAt) {
        if (frame.airliner.stallWarning) {
          triggerWarningPip('stall');
          nextWarnAt = now + 1.35;
        } else if (frame.airliner.gearWarning) {
          triggerWarningPip('gear');
          nextWarnAt = now + 1.55;
        }
      }
    },
    playModeChime(kind) {
      if (disposed || mode === 'off') return;
      if (!ctx) {
        pendingChime = kind;
        this.unlock();
        return;
      }
      this.unlock();
      playChimeNow(kind);
    },
    playFlapChange(flaps) {
      this.unlock();
      if (!canScheduleOneShot() || !masterGain) return;
      const dest: AudioNode = planePanner ?? masterGain;
      // 1. Crisp cockpit flap-lever mechanical detent click
      playNoiseBurst({
        pink: false,
        dur: 0.022,
        gain: 0.085,
        filterType: 'bandpass',
        startFreq: 2650,
        endFreq: 1350,
        q: 2.4,
        attack: 0.002,
        dest,
        priority: 'sfx',
      });
      // 2. Electric/hydraulic jackscrew flap actuator whir (subtle motor + airflow drag shift, zero musical notes)
      const extending = flaps > 0;
      playNoiseBurst({
        pink: true,
        delay: 0.02,
        dur: 0.26,
        gain: 0.068,
        filterType: 'bandpass',
        startFreq: extending ? 320 : 540,
        endFreq: extending ? 580 + flaps * 6 : 290,
        q: 2.2,
        attack: 0.03,
        dest,
        priority: 'sfx',
      });
      playTone(extending ? 1040 : 1180, 0.025, 0.22, 0.014, 'sine', extending ? 1220 : 940, {
        dest,
        priority: 'sfx',
        attackSec: 0.03,
      });
    },
    playGearToggle(down) {
      this.unlock();
      if (!canScheduleOneShot() || !masterGain) return;
      const dest: AudioNode = planePanner ?? masterGain;
      // 1. Heavy hydraulic gear-bay door release clunk + metallic unlatch
      playTone(128, 0, 0.11, 0.088, 'sine', 42, { dest, priority: 'sfx', attackSec: 0.004 });
      playNoiseBurst({
        pink: false,
        dur: 0.028,
        gain: 0.075,
        filterType: 'bandpass',
        startFreq: 1850,
        endFreq: 760,
        q: 2.0,
        attack: 0.003,
        dest,
        priority: 'sfx',
      });
      // 2. Hydraulic actuator pressure rush & open wheel-well turbulence
      playNoiseBurst({
        pink: true,
        delay: 0.04,
        dur: 0.42,
        gain: 0.095,
        filterType: 'bandpass',
        startFreq: down ? 260 : 420,
        endFreq: down ? 440 : 210,
        q: 1.4,
        attack: 0.06,
        dest,
        priority: 'sfx',
      });
      // 3. Heavy mechanical downlock / uplock structural thud into fuselage keel
      playTone(down ? 92 : 108, 0.36, 0.14, 0.11, 'sine', 34, { dest, priority: 'sfx', attackSec: 0.005 });
      playNoiseBurst({
        pink: true,
        delay: 0.36,
        dur: 0.12,
        gain: 0.085,
        filterType: 'lowpass',
        startFreq: 280,
        endFreq: 90,
        q: 1.2,
        attack: 0.006,
        dest,
        priority: 'sfx',
      });
    },
    playCameraClick() {
      this.unlock();
      if (!canScheduleOneShot()) return;
      playNoiseBurst({
        pink: false,
        dur: 0.032,
        gain: 0.08,
        filterType: 'bandpass',
        startFreq: 2200,
        endFreq: 950,
        q: 1.6,
        attack: 0.004,
      });
      playTone(740, 0, 0.04, 0.04, 'triangle', 520);
    },
    playTouchdown(grade, sinkMps, gearWasDown) {
      this.unlock();
      if (!canScheduleOneShot() || !masterGain) return;
      const safeSink = clamp(Math.abs(Number.isFinite(sinkMps) ? sinkMps : 1.5), 0.2, 8.0);
      const sinkNorm = smooth01(safeSink, 0.4, 4.8);
      const dest: AudioNode = planePanner ?? masterGain;

      // 1. Sink-scaled main-bogie dual-wheel tire chirp + hydraulic oleo strut thump
      if (gearWasDown) {
        if (grade === 'butter') {
          // Silky twin-bogie main-tire chirp (staggered 28 ms left/right kiss) + warm cushioned oleo thump
          playNoiseBurst({
            pink: false,
            dur: 0.072 + sinkNorm * 0.025,
            gain: 0.078 + sinkNorm * 0.038,
            filterType: 'bandpass',
            startFreq: 1840 + sinkNorm * 180,
            endFreq: 960,
            q: 2.8,
            attack: 0.010,
            dest,
            priority: 'sfx',
          });
          playNoiseBurst({
            pink: false,
            delay: 0.028,
            dur: 0.058 + sinkNorm * 0.020,
            gain: 0.052 + sinkNorm * 0.025,
            filterType: 'bandpass',
            startFreq: 1720 + sinkNorm * 150,
            endFreq: 900,
            q: 2.5,
            attack: 0.010,
            dest,
            priority: 'sfx',
          });
          playTone(96 + sinkNorm * 10, 0, 0.145 + sinkNorm * 0.03, 0.072 + sinkNorm * 0.038, 'sine', 40, {
            dest,
            priority: 'sfx',
            attackSec: 0.008,
          });
        } else if (grade === 'good') {
          // Crisp main bogie chirp + solid hydraulic oleo strut thump + staggered second bogie kiss
          playNoiseBurst({
            pink: false,
            dur: 0.088 + sinkNorm * 0.028,
            gain: 0.105 + sinkNorm * 0.055,
            filterType: 'bandpass',
            startFreq: 2150 + sinkNorm * 220,
            endFreq: 900,
            q: 3.0 + sinkNorm * 0.6,
            attack: 0.007,
            dest,
            priority: 'sfx',
          });
          playTone(112 + sinkNorm * 16, 0, 0.165 + sinkNorm * 0.035, 0.105 + sinkNorm * 0.05, 'sine', 38, {
            dest,
            priority: 'sfx',
            attackSec: 0.006,
          });
          playNoiseBurst({
            pink: false,
            delay: 0.042,
            dur: 0.068 + sinkNorm * 0.02,
            gain: 0.06 + sinkNorm * 0.03,
            filterType: 'bandpass',
            startFreq: 1920 + sinkNorm * 180,
            endFreq: 840,
            q: 2.6,
            attack: 0.008,
            dest,
            priority: 'sfx',
          });
        } else {
          // Hard / rough touchdown: twin sharp tire screeches + deep landing-gear impact + oleo compression
          playNoiseBurst({
            pink: false,
            dur: 0.115 + sinkNorm * 0.045,
            gain: 0.145 + sinkNorm * 0.065,
            filterType: 'bandpass',
            startFreq: 2450 + sinkNorm * 350,
            endFreq: 980,
            q: 4.2 + sinkNorm * 1.0,
            attack: 0.004,
            dest,
            priority: 'sfx',
          });
          playTone(124 + sinkNorm * 24, 0, 0.22 + sinkNorm * 0.06, 0.155 + sinkNorm * 0.065, 'sine', 30, {
            dest,
            priority: 'sfx',
            attackSec: 0.004,
          });
          playNoiseBurst({
            pink: false,
            delay: 0.052,
            dur: 0.105 + sinkNorm * 0.04,
            gain: 0.12 + sinkNorm * 0.055,
            filterType: 'bandpass',
            startFreq: 2250 + sinkNorm * 300,
            endFreq: 860,
            q: 3.8 + sinkNorm * 0.8,
            attack: 0.005,
            dest,
            priority: 'sfx',
          });
          playNoiseBurst({
            pink: true,
            delay: 0.012,
            dur: 0.16 + sinkNorm * 0.05,
            gain: 0.11 + sinkNorm * 0.05,
            filterType: 'lowpass',
            startFreq: 320 + sinkNorm * 90,
            endFreq: 95,
            q: 1.3,
            attack: 0.008,
            dest,
            priority: 'sfx',
          });
        }
      } else {
        // Gear-up belly contact scrape + hull thud
        playNoiseBurst({
          pink: true,
          dur: 0.26,
          gain: 0.15,
          filterType: 'bandpass',
          startFreq: 680,
          endFreq: 260,
          q: 1.4,
          attack: 0.008,
          dest,
          priority: 'sfx',
        });
        playTone(165, 0, 0.20, 0.125, 'triangle', 72, { dest, priority: 'sfx' });
      }

      // 2. Authentic concrete runway rollout rumble & oleo strut settling (replaces arcade victory jingles)
      if (!gearWasDown) {
        // Metallic belly-scrape friction rumble + flight-deck caution horn
        playNoiseBurst({
          pink: true,
          delay: 0.08,
          dur: 0.45,
          gain: 0.14,
          filterType: 'bandpass',
          startFreq: 520,
          endFreq: 190,
          q: 1.6,
          attack: 0.02,
          dest,
          priority: 'sfx',
        });
        playTone(800, 0.14, 0.12, 0.05, 'sine', undefined, { priority: 'sfx', attackSec: 0.004 });
        playTone(800, 0.30, 0.12, 0.05, 'sine', undefined, { priority: 'sfx', attackSec: 0.004 });
      } else {
        // Heavy 8-wheel concrete rollout rumble + slight strut rebound settle
        playNoiseBurst({
          pink: true,
          delay: 0.03,
          dur: 0.56 + sinkNorm * 0.16,
          gain: 0.095 + sinkNorm * 0.065,
          filterType: 'lowpass',
          startFreq: 210 + sinkNorm * 75,
          endFreq: 105,
          q: 1.15,
          attack: 0.025,
          dest,
          priority: 'sfx',
        });
        if (grade === 'hard' || grade === 'rough') {
          playTone(72 + sinkNorm * 14, 0.14, 0.18, 0.08 + sinkNorm * 0.04, 'sine', 32, {
            dest,
            priority: 'sfx',
            attackSec: 0.008,
          });
        }
      }
    },
    playNoseTouchdown(speedMps?: number) {
      if (!canPlay() || !ctx || !masterGain) return;
      const speedNorm = smooth01(Number.isFinite(speedMps) ? Math.abs(speedMps!) : 45, 15, 80);
      const dest: AudioNode = planePanner ?? masterGain;
      // Subtle lower-pitch nose-tire chirp + soft hydraulic nose-strut derotation thud
      playNoiseBurst({
        pink: false,
        dur: 0.058 + speedNorm * 0.022,
        gain: 0.055 + speedNorm * 0.045,
        filterType: 'bandpass',
        startFreq: 1380 + speedNorm * 240,
        endFreq: 680,
        q: 2.5,
        attack: 0.006,
        dest,
        priority: 'sfx',
      });
      playTone(94 + speedNorm * 12, 0.005, 0.115 + speedNorm * 0.025, 0.068 + speedNorm * 0.036, 'sine', 42, {
        dest,
        priority: 'sfx',
        attackSec: 0.005,
      });
    },
    playGpwsCallout(altM: number) {
      if (!canPlay() || !ctx || !masterGain || !Number.isFinite(altM) || altM <= 0) return;
      if (!canAcquireVoice('sfx', 2)) return;
      // Crisp, warm synthetic avionics radio-altimeter flare cadence stepping cleanly across
      // 30m / 15m / 9m / 6m / 3m (~100 / 50 / 30 / 20 / 10 ft) without harsh buzzing.
      if (altM >= 22) {
        // 30 m (~100 ft): calm glass-cockpit gate ping (A5 + soft octave shimmer)
        playTone(880, 0, 0.13, 0.048, 'sine', undefined, { priority: 'sfx', attackSec: 0.006 });
        playTone(1760, 0, 0.08, 0.014, 'sine', undefined, { priority: 'sfx', attackSec: 0.005 });
      } else if (altM >= 12) {
        // 15 m (~50 ft): threshold crossing cadence (B5 + subtle harmonic)
        playTone(987.77, 0, 0.115, 0.052, 'sine', undefined, { priority: 'sfx', attackSec: 0.005 });
        playTone(1975.53, 0, 0.068, 0.014, 'sine', undefined, { priority: 'sfx', attackSec: 0.005 });
      } else if (altM >= 7.5) {
        // 9 m (~30 ft): flare initiation step (C6 -> gentle G6 tick)
        playTone(1046.5, 0, 0.10, 0.054, 'sine', undefined, { priority: 'sfx', attackSec: 0.005 });
        playTone(1567.98, 0.048, 0.068, 0.024, 'sine', undefined, { priority: 'sfx', attackSec: 0.005 });
      } else if (altM >= 4.5) {
        // 6 m (~20 ft): hold flare / retard twin-pulse (D6 -> D6)
        playTone(1174.66, 0, 0.08, 0.056, 'sine', undefined, { priority: 'sfx', attackSec: 0.005 });
        playTone(1174.66, 0.085, 0.085, 0.048, 'sine', undefined, { priority: 'sfx', attackSec: 0.005 });
      } else {
        // 3 m (~10 ft): final kiss imminent double-step (E6 -> G6)
        playTone(1318.51, 0, 0.072, 0.058, 'sine', undefined, { priority: 'sfx', attackSec: 0.004 });
        playTone(1567.98, 0.072, 0.095, 0.052, 'sine', undefined, { priority: 'sfx', attackSec: 0.004 });
      }
    },
    playEagleEvent(kind) {
      this.unlock();
      if (!canScheduleOneShot() || !masterGain) return;
      const dest: AudioNode = eaglePanner ?? masterGain;
      if (kind === 'land') {
        // Panned physical raptor perch foley: talon-on-stone/wood contact thud + grit click + warm wing-fold brush
        playTone(140, 0, 0.085, 0.11, 'sine', 52, { dest, priority: 'sfx', attackSec: 0.004 });
        playNoiseBurst({
          pink: false,
          delay: 0.004,
          dur: 0.028,
          gain: 0.095,
          filterType: 'bandpass',
          startFreq: 2150,
          endFreq: 920,
          q: 2.2,
          attack: 0.002,
          dest,
          priority: 'sfx',
        });
        playNoiseBurst({
          pink: true,
          delay: 0.055,
          dur: 0.17,
          gain: 0.125,
          filterType: 'bandpass',
          startFreq: 320,
          endFreq: 580,
          q: 1.15,
          attack: 0.028,
          dest,
          priority: 'sfx',
        });
      } else if (kind === 'roll') {
        // Crisp aerodynamic wing-whip air whoosh during an acrobatic 360° barrel roll
        playNoiseBurst({
          pink: true,
          dur: 0.34,
          gain: 0.22,
          filterType: 'bandpass',
          startFreq: 320,
          endFreq: 1250,
          q: 1.5,
          attack: 0.045,
          dest,
        });
        playNoiseBurst({
          pink: true,
          delay: 0.18,
          dur: 0.26,
          gain: 0.15,
          filterType: 'bandpass',
          startFreq: 1050,
          endFreq: 380,
          q: 1.3,
          attack: 0.03,
          dest,
        });
      } else if (kind === 'bump') {
        // Soft aerodynamic wing-deflect puff when glancing off a building wall (non-intrusive tactile cue)
        playNoiseBurst({
          pink: true,
          dur: 0.14,
          gain: 0.16,
          filterType: 'lowpass',
          startFreq: 520,
          endFreq: 180,
          q: 0.9,
          attack: 0.01,
          dest,
        });
      } else {
        triggerWingbeat(0.95, 0.8);
        const takeoffTimer = setTimeout(() => {
          voiceTimers.delete(takeoffTimer);
          scheduledEventTimers.delete(takeoffTimer);
          if (canPlay()) triggerWingbeat(0.85, 0.65);
        }, 175);
        voiceTimers.add(takeoffTimer);
        scheduledEventTimers.add(takeoffTimer);
      }
    },
    dispose() {
      disposed = true;
      if (suspendTimer !== null) {
        clearTimeout(suspendTimer);
        suspendTimer = null;
      }
      if (hydrateTimer !== null) {
        clearTimeout(hydrateTimer);
        hydrateTimer = null;
      }
      if (hydrateRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(hydrateRaf);
        hydrateRaf = 0;
      }
      if (unlockTimer !== null) {
        clearTimeout(unlockTimer);
        unlockTimer = null;
      }
      if (unlockRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(unlockRaf);
        unlockRaf = 0;
      }
      unlockScheduled = false;
      pendingChime = null;
      scheduledEventTimers.clear();
      for (const timer of voiceTimers) {
        clearTimeout(timer);
      }
      voiceTimers.clear();
      activeOneShotVoices = 0;
      if (ctx) {
        const ac = ctx;
        ctx = null;
        void ac.close().catch(() => {});
      }
    },
  };
}
