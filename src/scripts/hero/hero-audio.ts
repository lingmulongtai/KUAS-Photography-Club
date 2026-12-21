import type { AirlinerCameraMode, AirlinerPhase, FlapsSetting, TouchdownGrade } from './airliner-flight';
import type { EagleFlightPhase } from './bird-flight';

export type SoundMode = 'off' | 'soft' | 'on';

export const SOUND_STORAGE_KEY = 'kuas-hero-sound-v1';

/** Downstroke phase angle (rad) where an eagle wingbeat sound fires cleanly on each power stroke. */
export const WINGBEAT_TRIGGER_RAD = 1.25;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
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

export interface AmbientAudioInput {
  aglM: number;
  nightFactor: number;
  rainIntensity: number;
  snowIntensity: number;
  urbanFactor: number;
  flying: boolean;
  vehicle: 'eagle' | 'airliner';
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
}

export function computeAmbientAudioParams(input: AmbientAudioInput): AmbientAudioParams {
  const agl = Math.max(0, Number.isFinite(input.aglM) ? input.aglM : 120);
  const night = clamp(input.nightFactor, 0, 1);
  const rain = clamp(input.rainIntensity, 0, 1);
  const snow = clamp(input.snowIntensity, 0, 1);
  const urban = clamp(input.urbanFactor, 0, 1);

  const lowCityAlt = 1 - smooth01(agl, 90, 420);
  const highSkyAlt = smooth01(agl, 110, 480);
  const flightDuck = input.flying ? (input.vehicle === 'airliner' ? 0.32 : 0.52) : 1.0;
  const snowHush = 1 - snow * 0.42;

  // Cozy low-altitude city hum that gently dissolves as you climb into the open sky
  const cityGain = clamp((0.028 + 0.082 * urban) * lowCityAlt * (1 - night * 0.34) * snowHush * flightDuck, 0, 0.12);
  const cityCutoff = clamp((240 + urban * 130 - night * 55) * (1 - snow * 0.32), 115, 420);

  // Soft open-sky breeze when perched at high overlooks (Shogunzuka / Hiei) or exploring aloft
  const breezeDuck = input.flying ? 0.25 : 1.0;
  const breezeGain = clamp((0.018 + highSkyAlt * 0.058 + rain * 0.025) * snowHush * breezeDuck, 0, 0.095);
  const breezeFreq = clamp(320 + highSkyAlt * 340 + rain * 160 - snow * 90, 220, 820);

  const rainGain = clamp(rain * 0.19 * (input.flying && input.vehicle === 'airliner' ? 0.55 : 1.0), 0, 0.21);
  const rainFreq = clamp(1200 + rain * 950, 900, 2400);

  // Gentle nature/night life cues when calm and near the ground
  const calmAlt = 1 - smooth01(agl, 60, 280);
  const noAirliner = !(input.flying && input.vehicle === 'airliner');
  const natureFactor = noAirliner && rain < 0.15 && snow < 0.2 ? calmAlt * (1 - night * 0.85) : 0;
  const nightCricketFactor = noAirliner && rain < 0.12 && snow < 0.12 ? calmAlt * smooth01(night, 0.4, 0.85) : 0;

  return { cityGain, cityCutoff, breezeGain, breezeFreq, rainGain, rainFreq, natureFactor, nightCricketFactor };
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
  let nextWarnAt = 0;
  let nextChirpAt = 0;
  let nextCricketAt = 0;
  let nextCityPulseAt = 0;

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

  /** Helper: play a single warm arcade musical tone (triangle/sine with soft bell envelope). */
  const playTone = (
    freq: number,
    delaySec: number,
    durSec: number,
    gainPeak: number,
    type: OscillatorType = 'triangle',
    endFreq?: number,
  ) => {
    if (!canScheduleOneShot() || !ctx || !masterGain) return;
    const t0 = ctx.currentTime + Math.max(0, delaySec);
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (endFreq !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + durSec);
    }
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gainPeak, t0 + Math.min(0.014, durSec * 0.25));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + durSec);
    osc.connect(g);
    g.connect(masterGain);
    osc.start(t0);
    osc.stop(t0 + durSec + 0.03);
  };

  /** Helper: play a shaped filtered noise burst (wingbeat, tire chirp, thunder, servo air). */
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
  }) => {
    if (!canScheduleOneShot() || !ctx || !masterGain) return;
    const buf = opts.pink === false ? whiteBuffer : pinkBuffer;
    if (!buf) return;
    const t0 = ctx.currentTime + Math.max(0, opts.delay ?? 0);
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
    g.gain.linearRampToValueAtTime(opts.gain, t0 + atk);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + opts.dur);
    src.connect(flt);
    flt.connect(g);
    g.connect(opts.dest ?? masterGain);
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
    });
  };

  const triggerNatureBird = () => {
    const base = 1650 + Math.random() * 550;
    playTone(base, 0, 0.07, 0.022, 'sine', base * 1.22);
    playTone(base * 1.15, 0.09, 0.08, 0.018, 'sine', base * 0.92);
  };

  const triggerNightCricket = () => {
    const f = 3550 + Math.random() * 260;
    for (let i = 0; i < 3; i++) {
      playTone(f, i * 0.055, 0.035, 0.0085, 'sine', f * 0.99);
    }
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

      // 1. Ambience (city hum, sky breeze, rain/snow, thunder, subtle Kyoto life cues)
      const amb = computeAmbientAudioParams({
        aglM: frame.aglM,
        nightFactor: frame.nightFactor,
        rainIntensity: frame.rainIntensity,
        snowIntensity: frame.snowIntensity,
        urbanFactor: frame.urbanFactor,
        flying: frame.flying,
        vehicle: frame.vehicle,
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

      if (amb.natureFactor > 0.25 && now >= nextChirpAt) {
        if (nextChirpAt > 0) triggerNatureBird();
        nextChirpAt = now + 4.5 + Math.random() * 6.5;
      }
      if (amb.nightCricketFactor > 0.35 && now >= nextCricketAt) {
        if (nextCricketAt > 0) triggerNightCricket();
        nextCricketAt = now + 2.8 + Math.random() * 4.5;
      }
      if (!frame.flying && amb.cityGain > 0.035 && now >= nextCityPulseAt) {
        if (nextCityPulseAt > 0) triggerCityPulse();
        nextCityPulseAt = now + 7.5 + Math.random() * 8.0;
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
      if (ctx) {
        const ac = ctx;
        ctx = null;
        void ac.close().catch(() => {});
      }
    },
  };
}
