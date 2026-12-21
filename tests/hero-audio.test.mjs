import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WINGBEAT_TRIGGER_RAD,
  computeAirlinerAudioParams,
  computeAmbientAudioParams,
  computeEagleAudioParams,
  createHeroAudio,
  detectWingbeatCrossing,
  parseSoundMode,
  soundModeGain,
} from '../src/scripts/hero/hero-audio.ts';

test('parseSoundMode and soundModeGain sanitize values and scale volume cleanly', () => {
  assert.equal(parseSoundMode('off'), 'off');
  assert.equal(parseSoundMode('soft'), 'soft');
  assert.equal(parseSoundMode('on'), 'on');
  assert.equal(parseSoundMode(null), 'on');
  assert.equal(parseSoundMode('invalid'), 'on');

  assert.equal(soundModeGain('off'), 0);
  assert.ok(soundModeGain('soft') > 0 && soundModeGain('soft') < soundModeGain('on'));
  assert.ok(soundModeGain('on') <= 0.75);
});

test('detectWingbeatCrossing fires once per forward downstroke crossing and ignores settling', () => {
  assert.equal(detectWingbeatCrossing(WINGBEAT_TRIGGER_RAD - 0.15, WINGBEAT_TRIGGER_RAD + 0.15, 0.8), true);
  assert.equal(detectWingbeatCrossing(WINGBEAT_TRIGGER_RAD + 0.2, WINGBEAT_TRIGGER_RAD + 0.5, 0.8), false);
  // Weak glide amplitude never triggers wingbeats
  assert.equal(detectWingbeatCrossing(WINGBEAT_TRIGGER_RAD - 0.15, WINGBEAT_TRIGGER_RAD + 0.15, 0.05), false);
  // Wrap-around near 2π without crossing trigger
  assert.equal(detectWingbeatCrossing(Math.PI * 2 - 0.1, 0.15, 0.9), false);
  // Tiny backward settle toward 0 never triggers
  assert.equal(detectWingbeatCrossing(WINGBEAT_TRIGGER_RAD + 0.05, WINGBEAT_TRIGGER_RAD - 0.05, 0.5), false);
});

test('eagle audio scales wind and dive whistle with speed, vertical dive, thermals, and banking', () => {
  const inactive = computeEagleAudioParams({
    active: false, phase: 'flying', speed: 40, vy: -8, bankDeg: 30,
    boostBlend: 1, diveTuck: 0.8, spreadBrake: 0, thermalLift: 1.5, cloudVeil: 0,
  });
  assert.equal(inactive.windGain, 0);
  assert.equal(inactive.diveGain, 0);

  const glide = computeEagleAudioParams({
    active: true, phase: 'flying', speed: 22, vy: -0.6, bankDeg: 0,
    boostBlend: 0, diveTuck: 0, spreadBrake: 0, thermalLift: 0, cloudVeil: 0,
  });
  const dive = computeEagleAudioParams({
    active: true, phase: 'flying', speed: 58, vy: -14, bankDeg: 35,
    boostBlend: 0.9, diveTuck: 0.85, spreadBrake: 0, thermalLift: 0, cloudVeil: 0.2,
  });
  const thermal = computeEagleAudioParams({
    active: true, phase: 'flying', speed: 22, vy: 1.2, bankDeg: -20,
    boostBlend: 0, diveTuck: 0, spreadBrake: 0, thermalLift: 1.8, cloudVeil: 0,
  });
  const landed = computeEagleAudioParams({
    active: true, phase: 'landed', speed: 0, vy: 0, bankDeg: 0,
    boostBlend: 0, diveTuck: 0, spreadBrake: 0, thermalLift: 0, cloudVeil: 0,
  });

  assert.ok(dive.windGain > glide.windGain && dive.windFreq > glide.windFreq);
  assert.ok(dive.diveGain > glide.diveGain && dive.diveFreq > glide.diveFreq);
  assert.ok(dive.pan > 0.1 && thermal.pan < -0.05);
  assert.equal(thermal.thermalGain, 0, 'thermal updraft tone must remain silent');
  assert.equal(glide.thermalGain, 0);
  assert.ok(landed.windGain < glide.windGain && landed.diveGain === 0);

  const audioSrc = readFileSync(new URL('../src/scripts/hero/hero-audio.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(audioSrc, /eagleThermalOsc/, 'thermal synth oscillators should be removed from audio graph');
});

test('airliner audio responds smoothly to throttle, spoilers/reverser, cockpit muffling, and stop state', () => {
  const approach = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 72, engineN1: 0.44, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'chase', cloudVeil: 0,
  });
  const takeoff = computeAirlinerAudioParams({
    active: true, phase: 'takeoff', speed: 75, engineN1: 0.98, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'chase', cloudVeil: 0,
  });
  const cockpit = computeAirlinerAudioParams({
    active: true, phase: 'flying', speed: 72, engineN1: 0.44, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'cockpit', cloudVeil: 0,
  });
  const rollout = computeAirlinerAudioParams({
    active: true, phase: 'rollout', speed: 55, engineN1: 0.25, bankDeg: 0,
    spoilers: 1, reverser: 1, cameraMode: 'chase', cloudVeil: 0,
  });
  const stopped = computeAirlinerAudioParams({
    active: true, phase: 'stopped', speed: 0, engineN1: 0.18, bankDeg: 0,
    spoilers: 0, reverser: 0, cameraMode: 'chase', cloudVeil: 0,
  });

  assert.ok(takeoff.humFreq > approach.humFreq && takeoff.humGain > approach.humGain);
  assert.ok(takeoff.whineFreq > approach.whineFreq);
  assert.ok(cockpit.airGain < approach.airGain && cockpit.humCutoff < approach.humCutoff);
  assert.ok(rollout.brakeGain > 0.12 && approach.brakeGain === 0);
  assert.equal(stopped.airGain, 0);
  assert.equal(stopped.brakeGain, 0);
  assert.ok(stopped.humGain > 0 && stopped.humGain < approach.humGain);
});

test('ambient audio blends low-altitude city hum, high-sky breeze, rain, snow hush, and flight ducking', () => {
  const lowCityDay = computeAmbientAudioParams({
    aglM: 60, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.9, flying: false, vehicle: 'eagle',
  });
  const highSkyDay = computeAmbientAudioParams({
    aglM: 520, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.9, flying: false, vehicle: 'eagle',
  });
  const lowCityNight = computeAmbientAudioParams({
    aglM: 60, nightFactor: 0.9, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.9, flying: false, vehicle: 'eagle',
  });
  const rainy = computeAmbientAudioParams({
    aglM: 80, nightFactor: 0, rainIntensity: 0.85, snowIntensity: 0,
    urbanFactor: 0.8, flying: false, vehicle: 'eagle',
  });
  const snowy = computeAmbientAudioParams({
    aglM: 80, nightFactor: 0, rainIntensity: 0, snowIntensity: 0.9,
    urbanFactor: 0.8, flying: false, vehicle: 'eagle',
  });
  const inPlane = computeAmbientAudioParams({
    aglM: 60, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.9, flying: true, vehicle: 'airliner',
  });

  assert.ok(lowCityDay.cityGain > highSkyDay.cityGain * 4);
  assert.ok(highSkyDay.breezeGain > lowCityDay.breezeGain);
  assert.ok(lowCityNight.cityGain < lowCityDay.cityGain);
  assert.ok(lowCityNight.nightCricketFactor > 0.5 && lowCityDay.nightCricketFactor === 0);
  assert.ok(lowCityDay.natureFactor > 0.5 && rainy.natureFactor === 0);
  assert.ok(rainy.rainGain > 0.14);
  assert.ok(snowy.cityCutoff < lowCityDay.cityCutoff);
  assert.ok(inPlane.cityGain < lowCityDay.cityGain * 0.5);
});

test('sound controls are tucked cleanly inside the sky panel with zero extra hero bar buttons', () => {
  const astro = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  const skyStart = astro.indexOf('<aside id="hero-sky-chip"');
  const skyEnd = astro.indexOf('</aside>', skyStart);
  assert.ok(skyStart > 0 && skyEnd > skyStart, 'expected hero-sky-chip panel');
  const skyPanel = astro.slice(skyStart, skyEnd);
  assert.match(skyPanel, /data-sound-control/);
  assert.match(skyPanel, /data-sound-mode="off"/);
  assert.match(skyPanel, /data-sound-mode="soft"/);
  assert.match(skyPanel, /data-sound-mode="on"/);

  const controlsStart = astro.indexOf('<div class="hero-controls">');
  const controlsEnd = astro.indexOf('<p class="scene-finishing"', controlsStart);
  const heroBar = astro.slice(controlsStart, controlsEnd);
  assert.doesNotMatch(heroBar, /data-sound/, 'sound toggle must not add buttons to the main hero control bar');
});

test('heroAudio.unlock defers AudioContext and noise-buffer synthesis off the click frame and builds airliner/rain lazily', async (t) => {
  let contextsCreated = 0;
  let buffersCreated = 0;
  let oscillatorsCreated = 0;
  const makeParam = (v = 0) => ({
    value: v,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
    setTargetAtTime() {},
  });
  class FakeAudioContext {
    sampleRate = 48000;
    currentTime = 1;
    state = 'running';
    destination = {};
    constructor() { contextsCreated++; }
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createGain() { return { gain: makeParam(0), connect() {} }; }
    createBiquadFilter() { return { type: 'lowpass', frequency: makeParam(440), Q: makeParam(1), connect() {} }; }
    createDynamicsCompressor() {
      return {
        threshold: makeParam(-10), knee: makeParam(14), ratio: makeParam(6),
        attack: makeParam(0.005), release: makeParam(0.14), connect() {},
      };
    }
    createStereoPanner() { return { pan: makeParam(0), connect() {} }; }
    createBuffer(_ch, len) {
      buffersCreated++;
      const arr = new Float32Array(len);
      return { duration: len / this.sampleRate, getChannelData: () => arr };
    }
    createBufferSource() { return { buffer: null, loop: false, connect() {}, start() {}, stop() {} }; }
    createOscillator() {
      oscillatorsCreated++;
      return { type: 'sine', frequency: makeParam(440), connect() {}, start() {}, stop() {} };
    }
  }
  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: FakeAudioContext };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());

  // Unlocking inside a user click must NOT synchronously construct AudioContext or noise buffers.
  audio.unlock();
  assert.equal(contextsCreated, 0, 'AudioContext creation must defer past the click frame paint');
  assert.equal(buffersCreated, 0, 'noise buffers must be synthesized cooperatively after the click frame');
  assert.equal(oscillatorsCreated, 0, 'airliner oscillators must remain unbuilt during unlock');

  // Chime queued during first tap plays automatically once AudioContext initializes on the next task.
  audio.playModeChime('flight-enter');
  assert.equal(contextsCreated, 0, 'mode chime still respects deferred unlock on the click frame');

  // Allow deferred unlock + cooperative buffer slices to complete.
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(contextsCreated, 1, 'AudioContext initializes asynchronously right after the click frame');
  assert.equal(buffersCreated, 2, 'pink and white buffers hydrate asynchronously in slices');
  assert.equal(oscillatorsCreated, 1, 'queued flight-enter chime played while airliner branch stays unbuilt');

  // Switching to airliner mode lazily wires the 4 persistent airliner oscillators.
  audio.update({
    dt: 0.016, aglM: 200, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.5,
    flying: true, vehicle: 'airliner',
    airliner: {
      phase: 'flying', speed: 80, engineN1: 0.7, bankDeg: 0, spoilers: 0, reverser: 0,
      cameraMode: 'chase', stallWarning: false, gearWarning: false, cloudVeil: 0,
    },
  });
  assert.equal(oscillatorsCreated, 5, 'airliner oscillators wire lazily only when airliner is active');
});
