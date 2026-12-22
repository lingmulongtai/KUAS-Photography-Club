import type { AirlinerCameraMode, AirlinerPhase, FlapsSetting, TouchdownGrade } from './airliner-flight';
import type { EagleFlightPhase } from './bird-flight';

export type SoundMode = 'off' | 'soft' | 'on';

export const SOUND_STORAGE_KEY = 'kuas-hero-sound-v1';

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

export function parseSoundMode(value: unknown): SoundMode {
  if (value === 'off' || value === 'soft' || value === 'on') return value;
  return 'on';
}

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
}

export interface EagleAudioParams {
  windGain: number;
  windFreq: number;
  diveGain: number;
  diveFreq: number;
  thermalGain: number;
  thermalFreq: number;
  pan: number;
}

export function computeEagleAudioParams(input: EagleAudioInput): EagleAudioParams {
  if (!input.active) {
    return { windGain: 0, windFreq: 280, diveGain: 0, diveFreq: 800, thermalGain: 0, thermalFreq: 523.25, pan: 0 };
  }
  const landed = input.phase === 'landed';
  const speedNorm = smooth01(input.speed, 6, 72);
  const boost = clamp(input.boostBlend, 0, 1);
  const dive = clamp(Math.max(input.diveTuck, smooth01(-input.vy, 2.5, 20)), 0, 1);
  const climb = smooth01(input.vy, 2, 16);
  const brake = clamp(input.spreadBrake, 0, 1);
  const cloud = clamp(input.cloudVeil, 0, 1);

  const windGain = landed
    ? 0.012
    : clamp(0.032 + speedNorm * 0.21 + boost * 0.085 + brake * 0.045 + cloud * 0.055, 0, 0.36);
  const windFreq = landed
    ? 220
    : clamp(250 + speedNorm * 820 + boost * 310 + dive * 420 - climb * 85 + brake * 140, 180, 2100);

  const diveGain = landed ? 0 : clamp(dive * (0.04 + speedNorm * 0.14) + boost * 0.035, 0, 0.20);
  const diveFreq = clamp(680 + speedNorm * 720 + dive * 560 + boost * 220, 520, 2200);

  const thermalGain = 0;
  const thermalFreq = 0;

  const pan = landed ? 0 : clamp(input.bankDeg / 45, -1, 1) * 0.28;
  return { windGain, windFreq, diveGain, diveFreq, thermalGain, thermalFreq, pan };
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
}

export interface AirlinerAudioParams {
  humFreq: number;
  humGain: number;
  humCutoff: number;
  whineFreq: number;
  whineGain: number;
  airGain: number;
  airFreq: number;
  brakeGain: number;
  pan: number;
}

export function computeAirlinerAudioParams(input: AirlinerAudioInput): AirlinerAudioParams {
  if (!input.active) {
    return {
      humFreq: 85,
      humGain: 0,
      humCutoff: 320,
      whineFreq: 420,
      whineGain: 0,
      airGain: 0,
      airFreq: 340,
      brakeGain: 0,
      pan: 0,
    };
  }
  const n1 = clamp(input.engineN1, 0, 1);
  const speedNorm = smooth01(input.speed, 12, 180);
  const cockpit = input.cameraMode === 'cockpit';
  const stopped = input.phase === 'stopped';
  const reverser = clamp(input.reverser, 0, 1);
  const spoilers = clamp(input.spoilers, 0, 1);
  const cloud = clamp(input.cloudVeil, 0, 1);

  // Warm, friendly arcade-aviation engine tone (soft dual-triangle + gentle turbofan shimmer)
  const humFreq = clamp(74 + n1 * 92 + speedNorm * 26 + reverser * 18, 64, 230);
  const humBase = stopped ? 0.036 : 0.052 + n1 * 0.125 + reverser * 0.05;
  const humGain = humBase * (cockpit ? 0.82 : 1.0);
  const humCutoff = (290 + n1 * 720 + speedNorm * 240 + reverser * 320) * (cockpit ? 0.72 : 1.0);

  const whineFreq = clamp(370 + n1 * 470 + speedNorm * 90, 320, 1080);
  const whineGain = (stopped ? 0.008 : 0.011 + n1 * 0.032) * (cockpit ? 0.78 : 1.0);

  const airGain = stopped
    ? 0
    : clamp((0.02 + speedNorm * 0.14 + cloud * 0.045) * (cockpit ? 0.58 : 1.0), 0, 0.22);
  const airFreq = clamp((280 + speedNorm * 880) * (cockpit ? 0.75 : 1.0), 220, 1450);

  const brakeSpeed = smooth01(input.speed, 10, 85);
  const brakeGain = stopped ? 0 : clamp((spoilers * 0.10 + reverser * 0.15) * brakeSpeed, 0, 0.24);

  const pan = stopped ? 0 : clamp(input.bankDeg / 35, -1, 1) * 0.22;
  return { humFreq, humGain, humCutoff, whineFreq, whineGain, airGain, airFreq, brakeGain, pan };
}

export type TrainAudioKind = 'shinkansen' | 'commuter' | 'randen';

export interface HeroAudioSeasons {
  spring: number;
  summer: number;
  autumn: number;
  winter: number;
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
  roadProximity?: number;
  winterFactor?: number;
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
}

export function computeAmbientAudioParams(input: AmbientAudioInput): AmbientAudioParams {
  const agl = Math.max(0, Number.isFinite(input.aglM) ? input.aglM : 120);
  const night = clamp(input.nightFactor, 0, 1);
  const rain = clamp(input.rainIntensity, 0, 1);
  const snow = clamp(input.snowIntensity, 0, 1);
  const urban = clamp(input.urbanFactor, 0, 1);
  const forest = clamp(input.forestFactor ?? 0, 0, 1);
  const mountain = clamp(input.mountainFactor ?? 0, 0, 1);
  const water = clamp(input.waterFactor ?? 0, 0, 1);
  const road = clamp(input.roadProximity ?? 0, 0, 1);
  const winter = clamp(input.winterFactor ?? 0, 0, 1);

  const lowCityAlt = 1 - smooth01(agl, 90, 420);
  const highSkyAlt = smooth01(agl, 110, 480);
  const flightDuck = input.flying ? (input.vehicle === 'airliner' ? 0.32 : 0.52) : 1.0;
  const winterHush = clamp(winter * (0.65 + snow * 0.35), 0, 1);
  const snowHush = (1 - snow * 0.42) * (1 - winterHush * 0.28);

  // Cozy low-altitude city hum that gently dissolves as you climb into the open sky
  const cityGain = clamp(
    (0.028 + 0.082 * urban + 0.024 * road) * lowCityAlt * (1 - night * 0.34) * snowHush * flightDuck,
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
  const breezeGain = clamp(
    (0.018 + highSkyAlt * 0.058 + mountain * 0.024 + rain * 0.025) * snowHush * breezeDuck + waterGain * 0.45,
    0,
    0.095,
  );
  const breezeFreq = clamp(320 + highSkyAlt * 340 + mountain * 85 + water * 140 + rain * 160 - snow * 90, 220, 820);

  const rainGain = clamp(rain * 0.19 * (input.flying && input.vehicle === 'airliner' ? 0.55 : 1.0), 0, 0.21);
  const rainFreq = clamp(1200 + rain * 950, 900, 2400);

  // Gentle nature/night life cues when calm and near the ground
  const calmAlt = 1 - smooth01(agl, 60, 280);
  const noAirliner = !(input.flying && input.vehicle === 'airliner');
  const birdWinterScale = 1 - winter * 0.85;
  const insectWinterGate = winter >= 0.5 ? 0 : 1 - winter * 2;
  const natureFactor =
    noAirliner && rain < 0.15 && snow < 0.2 ? calmAlt * (1 - night * 0.85) * birdWinterScale : 0;
  const nightCricketFactor =
    noAirliner && rain < 0.12 && snow < 0.12 ? calmAlt * smooth01(night, 0.4, 0.85) * insectWinterGate : 0;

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

export function computeTrainAudioParams(input: TrainAudioInput): TrainAudioParams {
  if (!Number.isFinite(input.presence) || input.presence <= 0.005) {
    return {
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

    return {
      rumbleGain,
      rumbleCutoff,
      rumbleQ,
      aeroGain,
      aeroFreq,
      motorGain,
      motorFreq,
      clackGain: 0,
      clackIntervalSec: 0,
      pan,
    };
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

export function computeCrossingAudioParams(input: CrossingAudioInput): CrossingAudioParams {
  const intensity = Number.isFinite(input.intensity) ? clamp(input.intensity, 0, 1) : 0;
  if (!input.active || intensity <= 0.015) {
    return { active: false, bellGain: 0, cutoffHz: 2400, strikeIntervalSec: 0.48, pan: 0 };
  }
  const flightDuck = input.flying ? (input.vehicle === 'airliner' ? 0.28 : 0.55) : 1.0;
  const bellGain = clamp(0.085 * intensity * flightDuck, 0, 0.085);
  const cutoffHz = lerp(1100, 5600, intensity);
  const strikeIntervalSec = input.isTram ? 0.54 : 0.48;
  const pan = clamp(Number.isFinite(input.pan) ? input.pan : 0, -1, 1);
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

export function computeSeasonalAudioParams(input: SeasonalAudioInput): SeasonalAudioParams {
  const agl = Math.max(0, Number.isFinite(input.aglM) ? input.aglM : 120);
  const night = clamp(input.nightFactor, 0, 1);
  const sunAlt = Number.isFinite(input.sunAltDeg) ? input.sunAltDeg : (1 - night) * 35 - night * 15;
  const hour = Number.isFinite(input.clockHour) ? ((input.clockHour % 24) + 24) % 24 : 12;
  const rain = clamp(input.rainIntensity, 0, 1);
  const snow = clamp(input.snowIntensity, 0, 1);
  const forest = clamp(input.forestFactor, 0, 1);
  const mountain = clamp(input.mountainFactor, 0, 1);
  const urban = clamp(input.urbanFactor, 0, 1);
  const spring = clamp(input.spring, 0, 1);
  const summer = clamp(input.summer, 0, 1);
  const autumn = clamp(input.autumn, 0, 1);
  const winter = clamp(input.winter, 0, 1);

  const isAirliner = input.flying && input.vehicle === 'airliner';
  const winterHush = clamp(winter * (0.65 + snow * 0.35) + snow * 0.25 * (1 - winter), 0, 1);

  // Leaf rustle / ridge wind character across the 4 seasons
  const seasonSum = spring + summer + autumn + winter;
  const wSp = seasonSum > 1e-4 ? spring / seasonSum : 0.35;
  const wSu = seasonSum > 1e-4 ? summer / seasonSum : 0.35;
  const wAu = seasonSum > 1e-4 ? autumn / seasonSum : 0.15;
  const wWi = seasonSum > 1e-4 ? winter / seasonSum : 0.15;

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
  const leafGain =
    isAirliner || foliage <= 0.01
      ? 0
      : clamp(
          (0.014 + foliage * 0.051) *
            smooth01(foliage, 0.01, 0.15) *
            leafAlt *
            leafWeather *
            winterFoliageScale *
            (input.flying ? 0.38 : 1.0),
          0,
          0.065,
        );

  // Delicate wildlife suppression under rain, snow, high altitude, or airliner cabin
  const wildlifeSuppressed = isAirliner || rain > 0.15 || snow > 0.15 || agl > 280;
  if (wildlifeSuppressed) {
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
  const wildlifeEnv = altFactor * weatherFactor * flightWildlife;
  const insectWinterGate = winter >= 0.5 ? 0 : 1 - winter * 2;

  // Spring: uguisu + daytime songbirds boosted in forests & morning (05:00..11:00 JST)
  const dayBirdGate = sunAlt > 2 ? smooth01(sunAlt, 2, 10) : 0;
  const morningFactor = smooth01(hour, 4.5, 6.0) * (1 - smooth01(hour, 10.0, 12.0));
  const morningBoost = 0.52 + 0.48 * morningFactor;
  const uguisuHabitat = clamp(0.22 + forest * 0.68 + mountain * 0.22 - urban * 0.15, 0.1, 1.0);
  const birdHabitat = clamp(0.32 + forest * 0.55 + mountain * 0.18 - urban * 0.10, 0.15, 1.0);
  const birdSeason =
    seasonSum > 1e-4 ? spring * 1.0 + summer * 0.38 + autumn * 0.45 + winter * 0.15 : 0.5 * (1 - winter * 0.85);

  const uguisuWeight = clamp(
    spring * dayBirdGate * morningBoost * uguisuHabitat * wildlifeEnv * (1 - winter * 0.85),
    0,
    1,
  );
  const springBirdWeight = clamp(birdSeason * dayBirdGate * morningBoost * birdHabitat * wildlifeEnv, 0, 1);

  // Summer: bright daytime minmin-zemi & chorus (> 6 deg) vs dawn/dusk higurashi ([-4, +14] deg)
  const higurashiSun =
    sunAlt > -4 && sunAlt < 14 ? smooth01(sunAlt, -4, 2) * (1 - smooth01(sunAlt, 7, 14)) : 0;
  const dayCicadaSun = sunAlt > 6 ? smooth01(sunAlt, 6, 18) : 0;
  const cicadaHabitat = clamp(0.45 + forest * 0.45 + mountain * 0.22 - urban * 0.12, 0.3, 1.0);
  const higurashiHabitat = clamp(0.32 + forest * 0.52 + mountain * 0.30 - urban * 0.12, 0.2, 1.0);

  const dayCicadaWeight = clamp(summer * dayCicadaSun * cicadaHabitat * wildlifeEnv * insectWinterGate, 0, 1);
  const cicadaBedGain = clamp(0.022 * summer * dayCicadaSun * cicadaHabitat * wildlifeEnv * insectWinterGate, 0, 0.022);
  const higurashiWeight = clamp(summer * higurashiSun * higurashiHabitat * wildlifeEnv * insectWinterGate, 0, 1);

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
 */
function buildNoiseBufferAsync(
  ctx: AudioContext,
  seconds: number,
  pink: boolean,
  isCancelled: () => boolean,
  onReady: (buf: AudioBuffer) => void,
): void {
  const length = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  let seed = pink ? 0x51a7c3 : 0x9b2d17;
  let i = 0;
  const CHUNK = 8192;

  const step = () => {
    if (isCancelled()) return;
    const end = Math.min(length, i + CHUNK);
    if (!pink) {
      for (; i < end; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        data[i] = ((seed / 0xffffffff) * 2 - 1) * 0.55;
      }
    } else {
      for (; i < end; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const white = (seed / 0xffffffff) * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.075;
        b6 = white * 0.115926;
      }
    }
    if (i < length) {
      setTimeout(step, 0);
      return;
    }
    // Crossfade loop ends (last ~8% blended into first ~8%) so loops never click.
    const fade = Math.min(Math.floor(length * 0.08), Math.floor(ctx.sampleRate * 0.12));
    for (let k = 0; k < fade; k++) {
      const t = k / fade;
      const tail = length - fade + k;
      data[k] = data[k] * t + data[tail] * (1 - t);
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

  // Global one-shot voice cap tracking (SFX reserve 4 of MAX_ONE_SHOT_VOICES)
  let activeOneShotVoices = 0;
  const voiceTimers = new Set<ReturnType<typeof setTimeout>>();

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

  // Eagle nodes
  let eagleWindFilter: BiquadFilterNode | null = null;
  let eagleWindGain: GainNode | null = null;
  let eagleDiveFilter: BiquadFilterNode | null = null;
  let eagleDiveGain: GainNode | null = null;
  let eaglePanner: StereoPannerNode | null = null;

  // Airliner nodes
  let planeHumOscA: OscillatorNode | null = null;
  let planeHumOscB: OscillatorNode | null = null;
  let planeHumOscC: OscillatorNode | null = null;
  let planeHumFilter: BiquadFilterNode | null = null;
  let planeHumGain: GainNode | null = null;
  let planeWhineOsc: OscillatorNode | null = null;
  let planeWhineGain: GainNode | null = null;
  let planeAirFilter: BiquadFilterNode | null = null;
  let planeAirGain: GainNode | null = null;
  let planeBrakeFilter: BiquadFilterNode | null = null;
  let planeBrakeGain: GainNode | null = null;
  let planePanner: StereoPannerNode | null = null;

  // Event & timer tracking
  let prevFlapPhase = NaN;
  let prevStormFlash = 0;
  let leafGustPhase = 0;
  let nextWarnAt = 0;
  let nextChirpAt = 0;
  let nextCicadaAt = 0;
  let nextCricketAt = 0;
  let nextCityPulseAt = 0;
  let nextTrainClackAt = 0;
  let nextCrossingBellAt = 0;

  const canPlay = () => !disposed && !hidden && mode !== 'off' && ctx !== null && ctx.state === 'running';
  const canScheduleOneShot = () => !disposed && !hidden && mode !== 'off' && ctx !== null && masterGain !== null;

  const makeLoopedNoise = (ac: AudioContext, buf: AudioBuffer) => {
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.start();
    return src;
  };

  const wireBaseGraph = (ac: AudioContext, master: GainNode) => {
    if (baseGraphReady || disposed || ctx !== ac || !pinkBuffer || !whiteBuffer) return;
    baseGraphReady = true;

    // 1. City & Sky Ambience
    const citySrc = makeLoopedNoise(ac, pinkBuffer);
    cityFilter = ac.createBiquadFilter();
    cityFilter.type = 'lowpass';
    cityFilter.frequency.value = 260;
    cityFilter.Q.value = 0.65;
    cityGain = ac.createGain();
    cityGain.gain.value = 0;
    citySrc.connect(cityFilter);
    cityFilter.connect(cityGain);
    cityGain.connect(master);

    const breezeSrc = makeLoopedNoise(ac, pinkBuffer);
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

    const ewSrc = makeLoopedNoise(ac, pinkBuffer);
    eagleWindFilter = ac.createBiquadFilter();
    eagleWindFilter.type = 'bandpass';
    eagleWindFilter.frequency.value = 340;
    eagleWindFilter.Q.value = 0.85;
    eagleWindGain = ac.createGain();
    eagleWindGain.gain.value = 0;
    ewSrc.connect(eagleWindFilter);
    eagleWindFilter.connect(eagleWindGain);
    eagleWindGain.connect(eagleOut);

    const edSrc = makeLoopedNoise(ac, whiteBuffer);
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

  /** Lazily construct the airliner synthesis branch only when flying the Boeing 787. */
  const ensureAirlinerBranch = () => {
    if (airlinerBranchReady || disposed || !ctx || !masterGain || !pinkBuffer) return;
    airlinerBranchReady = true;
    const ac = ctx;
    const master = masterGain;
    planePanner = typeof ac.createStereoPanner === 'function' ? ac.createStereoPanner() : null;
    const planeOut: AudioNode = planePanner ?? master;
    if (planePanner) planePanner.connect(master);

    planeHumOscA = ac.createOscillator();
    planeHumOscA.type = 'triangle';
    planeHumOscA.frequency.value = 110;
    planeHumOscB = ac.createOscillator();
    planeHumOscB.type = 'triangle';
    planeHumOscB.frequency.value = 111.3;
    planeHumOscC = ac.createOscillator();
    planeHumOscC.type = 'sine';
    planeHumOscC.frequency.value = 165; // Warm musical fifth harmonic for playful arcade character
    const fifthGain = ac.createGain();
    fifthGain.gain.value = 0.28;
    planeHumFilter = ac.createBiquadFilter();
    planeHumFilter.type = 'lowpass';
    planeHumFilter.frequency.value = 540;
    planeHumFilter.Q.value = 1.1;
    planeHumGain = ac.createGain();
    planeHumGain.gain.value = 0;
    planeHumOscA.connect(planeHumFilter);
    planeHumOscB.connect(planeHumFilter);
    planeHumOscC.connect(fifthGain);
    fifthGain.connect(planeHumFilter);
    planeHumFilter.connect(planeHumGain);
    planeHumGain.connect(planeOut);
    planeHumOscA.start();
    planeHumOscB.start();
    planeHumOscC.start();

    planeWhineOsc = ac.createOscillator();
    planeWhineOsc.type = 'sine';
    planeWhineOsc.frequency.value = 560;
    planeWhineGain = ac.createGain();
    planeWhineGain.gain.value = 0;
    planeWhineOsc.connect(planeWhineGain);
    planeWhineGain.connect(planeOut);
    planeWhineOsc.start();

    const paSrc = makeLoopedNoise(ac, pinkBuffer);
    planeAirFilter = ac.createBiquadFilter();
    planeAirFilter.type = 'bandpass';
    planeAirFilter.frequency.value = 480;
    planeAirFilter.Q.value = 0.75;
    planeAirGain = ac.createGain();
    planeAirGain.gain.value = 0;
    paSrc.connect(planeAirFilter);
    planeAirFilter.connect(planeAirGain);
    planeAirGain.connect(planeOut);

    const pbSrc = makeLoopedNoise(ac, pinkBuffer);
    planeBrakeFilter = ac.createBiquadFilter();
    planeBrakeFilter.type = 'lowpass';
    planeBrakeFilter.frequency.value = 620;
    planeBrakeFilter.Q.value = 1.2;
    planeBrakeGain = ac.createGain();
    planeBrakeGain.gain.value = 0;
    pbSrc.connect(planeBrakeFilter);
    planeBrakeFilter.connect(planeBrakeGain);
    planeBrakeGain.connect(planeOut);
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

  const scheduleGraphHydration = (ac: AudioContext, master: GainNode) => {
    if (hydrationStarted || disposed) return;
    hydrationStarted = true;
    const isCancelled = () => disposed || ctx !== ac;
    const startBuffers = () => {
      hydrateTimer = null;
      if (isCancelled()) return;
      buildNoiseBufferAsync(ac, 1.2, true, isCancelled, (pink) => {
        pinkBuffer = pink;
        buildNoiseBufferAsync(ac, 0.9, false, isCancelled, (white) => {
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
      limiter.threshold.value = -10;
      limiter.knee.value = 14;
      limiter.ratio.value = 6;
      limiter.attack.value = 0.005;
      limiter.release.value = 0.14;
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

  /** Trigger a feathered eagle wingbeat downstroke whoosh synced to flapPhase. */
  const triggerWingbeat = (strength: number, boost: number) => {
    if (!canPlay() || !ctx) return;
    const s = clamp(strength, 0.15, 1);
    const dest = eaglePanner ?? masterGain!;
    playNoiseBurst({
      pink: true,
      dur: 0.18 + s * 0.07,
      gain: 0.14 + s * 0.22 + boost * 0.08,
      filterType: 'bandpass',
      startFreq: 190 + boost * 70,
      endFreq: 460 + s * 160 + boost * 140,
      q: 1.25,
      attack: 0.032,
      dest,
    });
    // Soft low air-displacement thump beneath the feather whoosh
    playTone(86 + boost * 16, 0, 0.11, 0.045 * s, 'sine', 44);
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

  const triggerWarningPip = (kind: 'stall' | 'gear') => {
    if (kind === 'stall') {
      playTone(620, 0, 0.08, 0.065, 'triangle', 580);
      playTone(620, 0.11, 0.08, 0.065, 'triangle', 560);
    } else {
      playTone(523.25, 0, 0.09, 0.06, 'triangle');
      playTone(415.3, 0.12, 0.12, 0.055, 'triangle');
    }
  };

  const playChimeNow = (kind: 'flight-enter' | 'eagle' | 'airliner' | 'itami' | 'takeoff' | 'stopped') => {
    if (!canScheduleOneShot()) return;
    if (kind === 'itami' || kind === 'airliner') {
      // Warm Japanese airline 2-tone cabin chime (E5 -> C5)
      playTone(659.25, 0.0, 0.34, 0.11, 'triangle');
      playTone(1318.5, 0.0, 0.24, 0.035, 'sine');
      playTone(523.25, 0.19, 0.48, 0.12, 'triangle');
      playTone(1046.5, 0.19, 0.32, 0.035, 'sine');
    } else if (kind === 'flight-enter' || kind === 'eagle') {
      playNoiseBurst({
        pink: true,
        dur: 0.24,
        gain: 0.16,
        filterType: 'bandpass',
        startFreq: 260,
        endFreq: 720,
        q: 1.2,
        attack: 0.04,
      });
      playTone(523.25, 0.02, 0.16, 0.06, 'sine', 659.25);
    } else if (kind === 'takeoff') {
      playTone(523.25, 0, 0.16, 0.08, 'triangle');
      playTone(783.99, 0.11, 0.28, 0.09, 'triangle');
    } else if (kind === 'stopped') {
      playTone(587.33, 0, 0.22, 0.08, 'triangle');
      playTone(783.99, 0.14, 0.36, 0.09, 'triangle');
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
      if (parsed !== 'off') {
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

      // 1. Ambience (city hum, sky breeze, rain/snow, thunder, seasonal & spatial Kyoto soundscape)
      const amb = computeAmbientAudioParams({
        aglM: frame.aglM,
        nightFactor: frame.nightFactor,
        rainIntensity: frame.rainIntensity,
        snowIntensity: frame.snowIntensity,
        urbanFactor: frame.urbanFactor,
        flying: frame.flying,
        vehicle: frame.vehicle,
        forestFactor: frame.forestFactor,
        mountainFactor: frame.mountainFactor,
        waterFactor: frame.waterFactor,
        roadProximity: frame.roadProximity,
        winterFactor: frame.seasons?.winter,
      });
      cityGain?.gain.setTargetAtTime(amb.cityGain, now, 0.14);
      cityFilter?.frequency.setTargetAtTime(amb.cityCutoff, now, 0.16);
      breezeGain?.gain.setTargetAtTime(amb.breezeGain, now, 0.14);
      breezeFilter?.frequency.setTargetAtTime(amb.breezeFreq, now, 0.16);
      if (amb.rainGain > 0.001) ensureRainBranch();
      rainGain?.gain.setTargetAtTime(amb.rainGain, now, 0.12);
      rainFilter?.frequency.setTargetAtTime(amb.rainFreq, now, 0.14);

      if (frame.stormFlash > 0.35 && prevStormFlash <= 0.35) {
        triggerThunderRumble();
      }
      prevStormFlash = frame.stormFlash;

      // 1b. Seasonal foliage wind, cicada chorus, and 4-season Kyoto wildlife
      const hasSeasons = frame.seasons !== undefined;
      const sunAltDeg =
        frame.sunAltDeg ?? (1 - clamp(frame.nightFactor, 0, 1)) * 35 - clamp(frame.nightFactor, 0, 1) * 15;
      const clockHour = frame.clockHour ?? (frame.nightFactor > 0.5 ? 22 : 12);
      const seasonal = computeSeasonalAudioParams({
        aglM: frame.aglM,
        nightFactor: frame.nightFactor,
        sunAltDeg,
        clockHour,
        rainIntensity: frame.rainIntensity,
        snowIntensity: frame.snowIntensity,
        forestFactor: frame.forestFactor ?? 0,
        mountainFactor: frame.mountainFactor ?? 0,
        urbanFactor: frame.urbanFactor,
        flying: frame.flying,
        vehicle: frame.vehicle,
        spring: frame.seasons?.spring ?? 0,
        summer: frame.seasons?.summer ?? 0,
        autumn: frame.seasons?.autumn ?? 0,
        winter: frame.seasons?.winter ?? 0,
      });

      const dtClamped = Math.max(0, Math.min(0.1, Number.isFinite(frame.dt) ? frame.dt : 0.016));
      leafGustPhase += dtClamped;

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
        cicadaGainNode?.gain.setTargetAtTime(clamp(seasonal.cicadaBedGain * shimmer, 0, 0.022), now, 0.22);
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
      const tp = frame.train
        ? computeTrainAudioParams({
            presence: frame.train.presence,
            distM: frame.train.distM,
            speedMps: frame.train.speedMps,
            pan: frame.train.pan,
            kind: frame.train.kind,
            elevated: frame.train.elevated,
            radialVel: frame.train.radialVel,
            flying: frame.flying,
            vehicle: frame.vehicle,
          })
        : null;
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
      const cp = frame.crossing
        ? computeCrossingAudioParams({
            active: frame.crossing.active,
            intensity: frame.crossing.intensity,
            distM: frame.crossing.distM,
            pan: frame.crossing.pan,
            isTram: frame.crossing.isTram,
            flying: frame.flying,
            vehicle: frame.vehicle,
          })
        : { active: false, bellGain: 0, cutoffHz: 2400, strikeIntervalSec: 0.48, pan: 0 };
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
      const ep = computeEagleAudioParams(
        eagleActive && frame.eagle
          ? {
              active: true,
              phase: frame.eagle.phase,
              speed: frame.eagle.speed,
              vy: frame.eagle.vy,
              bankDeg: frame.eagle.bankDeg,
              boostBlend: frame.eagle.boostBlend,
              diveTuck: frame.eagle.diveTuck,
              spreadBrake: frame.eagle.spreadBrake,
              thermalLift: frame.eagle.thermalLift,
              cloudVeil: frame.eagle.cloudVeil,
            }
          : {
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
            },
      );
      eagleWindGain?.gain.setTargetAtTime(ep.windGain, now, tau);
      eagleWindFilter?.frequency.setTargetAtTime(ep.windFreq, now, tau);
      eagleDiveGain?.gain.setTargetAtTime(ep.diveGain, now, tau);
      eagleDiveFilter?.frequency.setTargetAtTime(ep.diveFreq, now, tau);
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
        const ap = computeAirlinerAudioParams(
          planeActive && frame.airliner
            ? {
                active: true,
                phase: frame.airliner.phase,
                speed: frame.airliner.speed,
                engineN1: frame.airliner.engineN1,
                bankDeg: frame.airliner.bankDeg,
                spoilers: frame.airliner.spoilers,
                reverser: frame.airliner.reverser,
                cameraMode: frame.airliner.cameraMode,
                cloudVeil: frame.airliner.cloudVeil,
              }
            : {
                active: false,
                phase: 'flying',
                speed: 0,
                engineN1: 0,
                bankDeg: 0,
                spoilers: 0,
                reverser: 0,
                cameraMode: 'chase',
                cloudVeil: 0,
              },
        );
        planeHumOscA?.frequency.setTargetAtTime(ap.humFreq, now, tau);
        planeHumOscB?.frequency.setTargetAtTime(ap.humFreq * 1.012, now, tau);
        planeHumOscC?.frequency.setTargetAtTime(ap.humFreq * 1.5, now, tau);
        planeHumFilter?.frequency.setTargetAtTime(ap.humCutoff, now, tau);
        planeHumGain?.gain.setTargetAtTime(ap.humGain, now, tau);
        planeWhineOsc?.frequency.setTargetAtTime(ap.whineFreq, now, tau);
        planeWhineGain?.gain.setTargetAtTime(ap.whineGain, now, tau);
        planeAirFilter?.frequency.setTargetAtTime(ap.airFreq, now, tau);
        planeAirGain?.gain.setTargetAtTime(ap.airGain, now, tau);
        planeBrakeGain?.gain.setTargetAtTime(ap.brakeGain, now, tau);
        planePanner?.pan.setTargetAtTime(ap.pan, now, 0.08);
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
      if (!canScheduleOneShot()) return;
      const pitch = flaps === 30 ? 587.33 : flaps === 15 ? 493.88 : 392.0;
      playNoiseBurst({
        pink: true,
        dur: 0.12,
        gain: 0.08,
        filterType: 'bandpass',
        startFreq: 420,
        endFreq: flaps > 0 ? 780 : 300,
        q: 2.0,
        attack: 0.02,
      });
      playTone(pitch * 0.9, 0, 0.09, 0.075, 'triangle', pitch);
    },
    playGearToggle(down) {
      this.unlock();
      if (!canScheduleOneShot()) return;
      playTone(down ? 330 : 210, 0, 0.22, 0.07, 'triangle', down ? 170 : 360);
      playTone(down ? 659.25 : 523.25, 0.18, 0.11, 0.065, 'sine');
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
      if (!canScheduleOneShot()) return;
      const impact = clamp(sinkMps / 4.5, 0.25, 1.15);
      // 1. Crisp rubber tire chirp + cushioned gear thump
      if (gearWasDown) {
        playNoiseBurst({
          pink: false,
          dur: 0.095,
          gain: 0.12 + impact * 0.08,
          filterType: 'bandpass',
          startFreq: 1950,
          endFreq: 860,
          q: 2.8,
          attack: 0.008,
        });
        playTone(108 + impact * 20, 0, 0.16, 0.13 * impact, 'sine', 38);
      } else {
        playTone(180, 0, 0.18, 0.12, 'triangle', 95);
      }

      // 2. Charming arcade touchdown jingle
      if (!gearWasDown) {
        playTone(659.25, 0.12, 0.11, 0.08, 'triangle');
        playTone(523.25, 0.24, 0.11, 0.08, 'triangle');
        playTone(659.25, 0.36, 0.16, 0.08, 'triangle');
      } else if (grade === 'butter') {
        const notes = [523.25, 659.25, 783.99, 987.77, 1174.66];
        notes.forEach((n, idx) => playTone(n, 0.12 + idx * 0.068, 0.32, 0.09, 'triangle'));
      } else if (grade === 'good') {
        const notes = [523.25, 659.25, 783.99];
        notes.forEach((n, idx) => playTone(n, 0.12 + idx * 0.085, 0.28, 0.09, 'triangle'));
      } else if (grade === 'hard') {
        playTone(392.0, 0.13, 0.16, 0.085, 'triangle');
        playTone(523.25, 0.25, 0.24, 0.085, 'triangle');
      } else {
        playTone(329.63, 0.13, 0.13, 0.08, 'triangle');
        playTone(293.66, 0.24, 0.13, 0.08, 'triangle');
        playTone(261.63, 0.36, 0.22, 0.085, 'triangle');
      }
    },
    playEagleEvent(kind) {
      this.unlock();
      if (!canScheduleOneShot()) return;
      if (kind === 'land') {
        // Quick light feather flutter + warm perched flute-chirp
        playNoiseBurst({
          pink: true,
          dur: 0.13,
          gain: 0.14,
          filterType: 'bandpass',
          startFreq: 340,
          endFreq: 640,
          q: 1.3,
        });
        playTone(987.77, 0.08, 0.13, 0.048, 'sine', 783.99);
        playTone(783.99, 0.20, 0.16, 0.042, 'sine', 659.25);
      } else if (kind === 'roll') {
        // Crisp aerodynamic wing-whip air whoosh during an acrobatic 360° barrel roll
        const dest = eaglePanner ?? masterGain!;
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
        const dest = eaglePanner ?? masterGain!;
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
        setTimeout(() => {
          if (canPlay()) triggerWingbeat(0.85, 0.65);
        }, 175);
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
