import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_ONE_SHOT_VOICES,
  WINGBEAT_TRIGGER_RAD,
  adjustSeasonsForLocation,
  computeAirlinerAudioParams,
  computeAmbientAudioParams,
  computeCrossingAudioParams,
  computeEagleAudioParams,
  computeSeasonalAudioParams,
  computeTrainAudioParams,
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
  assert.ok(thermal.thermalGain > 0 && thermal.thermalGain <= 0.055, 'thermal updraft activates subtle airy shimmer');
  assert.ok(thermal.thermalFreq > 680 && thermal.thermalFreq <= 1780, 'thermal shimmer frequency rises into airy high-mid band');
  assert.equal(glide.thermalGain, 0);
  assert.equal(glide.thermalFreq, 0);
  assert.equal(landed.thermalGain, 0);
  assert.equal(inactive.thermalGain, 0);
  assert.ok(landed.windGain < glide.windGain && landed.diveGain === 0);

  const audioSrc = readFileSync(new URL('../src/scripts/hero/hero-audio.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(audioSrc, /eagleThermalOsc/, 'thermal shimmer uses filtered noise with zero synth oscillators');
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

test('computeTrainAudioParams handles silence threshold, Shinkansen Doppler/no-clack, commuter/Randen elevation & cadence, and flight ducking', () => {
  const silent = computeTrainAudioParams({
    presence: 0.005, distM: 400, speedMps: 60, pan: 0.5,
    kind: 'shinkansen', elevated: true, radialVel: -40,
  });
  assert.deepEqual(silent, {
    rumbleGain: 0, rumbleCutoff: 0, rumbleQ: 0,
    aeroGain: 0, aeroFreq: 0,
    motorGain: 0, motorFreq: 0,
    clackGain: 0, clackIntervalSec: 0,
    pan: 0,
  });

  const shinkApproach = computeTrainAudioParams({
    presence: 1, distM: 45, speedMps: 72, pan: -0.4,
    kind: 'shinkansen', elevated: true, radialVel: -60,
  });
  const shinkRecede = computeTrainAudioParams({
    presence: 1, distM: 45, speedMps: 72, pan: 0.4,
    kind: 'shinkansen', elevated: true, radialVel: 60,
  });
  const shinkSlow = computeTrainAudioParams({
    presence: 1, distM: 45, speedMps: 15, pan: 0,
    kind: 'shinkansen', elevated: true, radialVel: 0,
  });
  assert.ok(shinkApproach.aeroGain > shinkApproach.rumbleGain, 'shinkansen aero whoosh dominates rumble');
  assert.ok(shinkApproach.aeroGain <= 0.11);
  assert.ok(shinkApproach.aeroFreq > shinkRecede.aeroFreq, 'approaching shinkansen is Doppler-shifted higher');
  assert.equal(shinkApproach.clackGain, 0, 'continuous welded rail has zero rail-joint clack');
  assert.equal(shinkApproach.clackIntervalSec, 0);
  assert.equal(shinkApproach.motorGain, 0, 'shinkansen motor hum is muted above 30 m/s');
  assert.ok(shinkSlow.motorGain > 0 && shinkSlow.motorGain <= 0.014, 'slow departing shinkansen keeps subtle traction hum');

  const commuterGround = computeTrainAudioParams({
    presence: 1, distM: 35, speedMps: 20, pan: 0.25,
    kind: 'commuter', elevated: false, radialVel: 0,
  });
  const commuterElevated = computeTrainAudioParams({
    presence: 1, distM: 35, speedMps: 20, pan: 0.25,
    kind: 'commuter', elevated: true, radialVel: 0,
  });
  assert.ok(commuterElevated.rumbleGain > 0 && commuterElevated.rumbleGain <= 0.16);
  assert.equal(commuterElevated.rumbleQ, 1.35);
  assert.ok(commuterElevated.rumbleCutoff < commuterGround.rumbleCutoff, 'elevated viaduct lowers rumble cutoff');
  assert.ok(commuterGround.motorGain > 0 && commuterGround.motorGain <= 0.014);
  assert.ok(Math.abs(commuterGround.clackIntervalSec - 25 / 20) < 1e-6);
  assert.ok(commuterGround.clackGain > 0);

  const randen = computeTrainAudioParams({
    presence: 0.9, distM: 25, speedMps: 10, pan: -0.3,
    kind: 'randen', elevated: false, radialVel: 0,
  });
  assert.ok(randen.motorGain > 0 && randen.motorGain <= 0.014);
  assert.ok(Math.abs(randen.clackIntervalSec - 14 / 10) < 1e-6);
  assert.ok(randen.clackGain > 0);

  const inEagle = computeTrainAudioParams({
    presence: 1, distM: 35, speedMps: 20, pan: 0,
    kind: 'commuter', elevated: false, radialVel: 0,
    flying: true, vehicle: 'eagle',
  });
  const inAirliner = computeTrainAudioParams({
    presence: 1, distM: 35, speedMps: 20, pan: 0,
    kind: 'commuter', elevated: false, radialVel: 0,
    flying: true, vehicle: 'airliner',
  });
  assert.ok(Math.abs(inEagle.rumbleGain / commuterGround.rumbleGain - 0.55) < 1e-6);
  assert.ok(Math.abs(inAirliner.rumbleGain / commuterGround.rumbleGain - 0.28) < 1e-6);
});

test('computeCrossingAudioParams enforces strict inactive silence, distance air-absorption, tram cadence, and flight ducking', () => {
  const inactiveFlag = computeCrossingAudioParams({
    active: false, intensity: 0.95, distM: 12, pan: 0.6, isTram: false,
  });
  assert.deepEqual(inactiveFlag, {
    active: false, bellGain: 0, cutoffHz: 2400, strikeIntervalSec: 0.48, pan: 0,
  });

  const belowFloor = computeCrossingAudioParams({
    active: true, intensity: 0.015, distM: 450, pan: -0.5, isTram: true,
  });
  assert.deepEqual(belowFloor, {
    active: false, bellGain: 0, cutoffHz: 2400, strikeIntervalSec: 0.48, pan: 0,
  });

  const nearRail = computeCrossingAudioParams({
    active: true, intensity: 0.9, distM: 18, pan: -0.35, isTram: false,
  });
  const farRail = computeCrossingAudioParams({
    active: true, intensity: 0.2, distM: 180, pan: 0.35, isTram: false,
  });
  const tram = computeCrossingAudioParams({
    active: true, intensity: 0.6, distM: 30, pan: 0.1, isTram: true,
  });
  const inAirliner = computeCrossingAudioParams({
    active: true, intensity: 0.9, distM: 18, pan: 0, isTram: false,
    flying: true, vehicle: 'airliner',
  });

  assert.equal(nearRail.active, true);
  assert.ok(nearRail.bellGain > 0 && nearRail.bellGain <= 0.085 * 0.9 + 1e-9);
  assert.equal(nearRail.strikeIntervalSec, 0.48);
  assert.equal(tram.strikeIntervalSec, 0.54);
  assert.ok(nearRail.cutoffHz > farRail.cutoffHz, 'distant crossing bell is muffled by air absorption');
  assert.ok(Math.abs(nearRail.cutoffHz - (1100 + (5600 - 1100) * 0.9)) < 1e-6);
  assert.ok(Math.abs(inAirliner.bellGain - nearRail.bellGain * 0.28) < 1e-6);
});

test('computeSeasonalAudioParams captures all 4 Kyoto seasons, dawn/dusk higurashi swap, winter ridge wind, and suppression gates', () => {
  const base = {
    aglM: 35, nightFactor: 0, sunAltDeg: 25, clockHour: 8,
    rainIntensity: 0, snowIntensity: 0,
    forestFactor: 0.85, mountainFactor: 0.4, urbanFactor: 0.1,
    flying: false, vehicle: 'eagle',
    spring: 0, summer: 0, autumn: 0, winter: 0,
  };

  const springMorningForest = computeSeasonalAudioParams({ ...base, spring: 1, clockHour: 7, sunAltDeg: 22 });
  const springAfternoonForest = computeSeasonalAudioParams({ ...base, spring: 1, clockHour: 15, sunAltDeg: 22 });
  const springUrban = computeSeasonalAudioParams({
    ...base, spring: 1, clockHour: 7, sunAltDeg: 22, forestFactor: 0, mountainFactor: 0, urbanFactor: 0.95,
  });
  const springNight = computeSeasonalAudioParams({ ...base, spring: 1, clockHour: 22, sunAltDeg: -10, nightFactor: 0.9 });

  assert.ok(springMorningForest.uguisuWeight > 0.5 && springMorningForest.springBirdWeight > 0.5);
  assert.ok(springMorningForest.uguisuWeight > springAfternoonForest.uguisuWeight, 'morning boosts uguisu');
  assert.ok(springMorningForest.uguisuWeight > springUrban.uguisuWeight, 'forest boosts uguisu over urban');
  assert.equal(springNight.uguisuWeight, 0);
  assert.equal(springNight.springBirdWeight, 0);

  const summerMidday = computeSeasonalAudioParams({ ...base, summer: 1, clockHour: 13, sunAltDeg: 48, nightFactor: 0 });
  const summerDusk = computeSeasonalAudioParams({ ...base, summer: 1, clockHour: 18.5, sunAltDeg: 4, nightFactor: 0.2 });

  assert.ok(summerMidday.cicadaBedGain > 0.01 && summerMidday.cicadaBedGain <= 0.022);
  assert.ok(summerMidday.dayCicadaWeight > 0.5);
  assert.equal(summerMidday.higurashiWeight, 0);
  assert.ok(summerDusk.higurashiWeight > 0.5, 'dusk activates Kyoto higurashi');
  assert.equal(summerDusk.dayCicadaWeight, 0, 'twilight drops daytime cicada');
  assert.equal(summerDusk.cicadaBedGain, 0);

  const autumnNight = computeSeasonalAudioParams({ ...base, autumn: 1, clockHour: 21, sunAltDeg: -12, nightFactor: 0.85 });
  const autumnNoon = computeSeasonalAudioParams({ ...base, autumn: 1, clockHour: 12, sunAltDeg: 35, nightFactor: 0 });

  assert.ok(autumnNight.autumnInsectWeight > 0.5);
  assert.equal(autumnNoon.autumnInsectWeight, 0);
  assert.ok(autumnNight.leafCutoff >= 950 && autumnNight.leafCutoff <= 1550, 'autumn leaves have crisp brighter cutoff');
  assert.ok(autumnNight.leafCutoff > summerMidday.leafCutoff);

  const winterMountain = computeSeasonalAudioParams({
    ...base, winter: 1, clockHour: 8, sunAltDeg: 22, forestFactor: 0.25, mountainFactor: 0.85,
  });
  assert.ok(winterMountain.winterHush > 0.5);
  assert.equal(winterMountain.cicadaBedGain, 0);
  assert.equal(winterMountain.dayCicadaWeight, 0);
  assert.equal(winterMountain.higurashiWeight, 0);
  assert.equal(winterMountain.autumnInsectWeight, 0);
  assert.ok(winterMountain.leafCutoff >= 520 && winterMountain.leafCutoff <= 860, 'winter ridge leaf cutoff is narrow & low');
  assert.ok(Math.abs(winterMountain.leafQ - 2.1) < 1e-6, 'winter mountain ridge has Q = 2.1');
  assert.ok(
    winterMountain.springBirdWeight < springMorningForest.springBirdWeight * 0.22,
    'winter drops daytime birds by ~85%',
  );

  // Delicate wildlife suppression gates: rain > 0.15, snow > 0.15, aglM > 280, airliner mode
  for (const suppressed of [
    computeSeasonalAudioParams({ ...base, summer: 1, sunAltDeg: 45, rainIntensity: 0.2 }),
    computeSeasonalAudioParams({ ...base, spring: 1, sunAltDeg: 25, snowIntensity: 0.2 }),
    computeSeasonalAudioParams({ ...base, summer: 1, sunAltDeg: 45, aglM: 290 }),
    computeSeasonalAudioParams({ ...base, spring: 1, sunAltDeg: 25, flying: true, vehicle: 'airliner' }),
  ]) {
    assert.equal(suppressed.cicadaBedGain, 0);
    assert.equal(suppressed.uguisuWeight, 0);
    assert.equal(suppressed.springBirdWeight, 0);
    assert.equal(suppressed.dayCicadaWeight, 0);
    assert.equal(suppressed.higurashiWeight, 0);
    assert.equal(suppressed.autumnInsectWeight, 0);
  }
});

function createInstrumentedAudioEnv() {
  const createdOscs = [];
  const createdSources = [];
  const createdFilters = [];
  const createdGains = [];
  const createdPanners = [];
  let activeCtx = null;

  const makeParam = (v = 0) => {
    const p = {
      value: v,
      targets: [],
      setValueAtTime(val) { p.value = val; },
      linearRampToValueAtTime(val) { p.value = val; },
      exponentialRampToValueAtTime(val) { p.value = val; },
      setTargetAtTime(val, t, tau) {
        p.value = val;
        p.targets.push({ val, t, tau });
      },
    };
    return p;
  };

  class InstrumentedAudioContext {
    sampleRate = 48000;
    currentTime = 1;
    state = 'running';
    destination = {};
    constructor() { activeCtx = this; }
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createGain() {
      const node = { gain: makeParam(0), connect() {}, disconnect() {} };
      createdGains.push(node);
      return node;
    }
    createBiquadFilter() {
      const node = { type: 'lowpass', frequency: makeParam(440), Q: makeParam(1), connect() {}, disconnect() {} };
      createdFilters.push(node);
      return node;
    }
    createDynamicsCompressor() {
      return {
        threshold: makeParam(-10), knee: makeParam(14), ratio: makeParam(6),
        attack: makeParam(0.005), release: makeParam(0.14), connect() {},
      };
    }
    createStereoPanner() {
      const node = { pan: makeParam(0), connect() {}, disconnect() {} };
      createdPanners.push(node);
      return node;
    }
    createBuffer(_ch, len) {
      const arr = new Float32Array(len);
      return { duration: len / this.sampleRate, getChannelData: () => arr };
    }
    createBufferSource() {
      const node = { buffer: null, loop: false, onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      createdSources.push(node);
      return node;
    }
    createOscillator() {
      const node = {
        type: 'sine',
        frequency: makeParam(440),
        onended: null,
        connect() {},
        start() {},
        stop() {},
        disconnect() {},
      };
      createdOscs.push(node);
      return node;
    }
  }

  return {
    AudioContext: InstrumentedAudioContext,
    get ctx() { return activeCtx; },
    createdOscs,
    createdSources,
    createdFilters,
    createdGains,
    createdPanners,
  };
}

/** Wait until async cooperative pink + white noise buffers finish and wireBaseGraph creates the 4 base beds. */
async function waitForBaseHydration(env, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (env.createdSources.length >= 4) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(env.createdSources.length >= 4, 'expected base noise graph to finish hydrating');
}

test('crossing bell stays strictly silent when inactive, rings 4 partials + click when active, and stops immediately', async (t) => {
  const env = createInstrumentedAudioEnv();
  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: env.AudioContext };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());
  audio.unlock();
  await waitForBaseHydration(env);

  const baseFrame = {
    dt: 0.016, aglM: 40, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.6,
    flying: false, vehicle: 'eagle',
    roadProximity: 0.3,
  };

  // Inactive crossing (even at high intensity) or intensity <= 0.015 must create ZERO oscillators
  audio.update({ ...baseFrame, crossing: { active: false, intensity: 0.95, distM: 15, pan: 0.2, isTram: false } });
  env.ctx.currentTime += 1.0;
  audio.update({ ...baseFrame, crossing: { active: true, intensity: 0.01, distM: 400, pan: 0.2, isTram: false } });
  assert.equal(env.createdOscs.length, 0, 'inactive or sub-threshold crossing must never ring');

  // Active crossing rings immediately with 4 bell partials (710, 745, 1485, 2290 Hz) + 1 striker noise click
  const sourcesBefore = env.createdSources.length;
  env.ctx.currentTime += 0.2;
  audio.update({ ...baseFrame, crossing: { active: true, intensity: 0.85, distM: 20, pan: -0.4, isTram: false } });
  assert.equal(env.createdOscs.length, 4, 'first crossing strike spawns 4 bell partial oscillators');
  assert.deepEqual(
    env.createdOscs.map((o) => o.frequency.value),
    [710, 745, 1485, 2290],
    'bell partials match Japanese crossing frequencies',
  );
  assert.equal(env.createdSources.length - sourcesBefore, 1, 'strike includes 9 ms white-noise striker click');

  // Within strike interval (0.2 s < 0.48 s): no new strike yet
  env.ctx.currentTime += 0.2;
  audio.update({ ...baseFrame, crossing: { active: true, intensity: 0.85, distM: 20, pan: -0.4, isTram: false } });
  assert.equal(env.createdOscs.length, 4);

  // After strike interval (0.35 s -> total 0.55 s >= 0.48 s): 2nd strike fires
  env.ctx.currentTime += 0.35;
  audio.update({ ...baseFrame, crossing: { active: true, intensity: 0.85, distM: 20, pan: -0.4, isTram: false } });
  assert.equal(env.createdOscs.length, 8, 'second crossing strike fires after 0.48 s interval');

  // Flip active -> false: stops IMMEDIATELY even as time advances well past strike interval
  env.ctx.currentTime += 0.6;
  audio.update({ ...baseFrame, crossing: { active: false, intensity: 0.85, distM: 20, pan: -0.4, isTram: false } });
  env.ctx.currentTime += 1.0;
  audio.update({ ...baseFrame, crossing: { active: false, intensity: 0.85, distM: 20, pan: -0.4, isTram: false } });
  assert.equal(env.createdOscs.length, 8, 'crossing bell stops immediately when active becomes false');
});

test('train branch constructs lazily only when train presence exceeds threshold and clacks only for commuter/Randen', async (t) => {
  const env = createInstrumentedAudioEnv();
  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: env.AudioContext };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());
  audio.unlock();
  await waitForBaseHydration(env);

  const baseFrame = {
    dt: 0.016, aglM: 50, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.6,
    flying: false, vehicle: 'eagle',
    roadProximity: 0.2,
  };

  // Sub-threshold train presence must NOT wire the train branch
  audio.update({
    ...baseFrame,
    train: { presence: 0.002, distM: 500, speedMps: 20, pan: 0, kind: 'commuter', elevated: false, radialVel: 0 },
  });
  assert.equal(env.createdOscs.length, 0, 'train motor oscillator stays unbuilt below presence threshold');

  // Shinkansen wires the 1 lazy traction oscillator + 2 looped noise beds, with ZERO clack bursts
  const sourcesBeforeTrain = env.createdSources.length;
  audio.update({
    ...baseFrame,
    train: { presence: 0.85, distM: 55, speedMps: 68, pan: -0.2, kind: 'shinkansen', elevated: true, radialVel: -45 },
  });
  assert.equal(env.createdOscs.length, 1, 'train branch lazily creates 1 traction oscillator');
  assert.equal(env.createdSources.length - sourcesBeforeTrain, 2, 'shinkansen adds only rumble + aero beds (0 clacks)');

  // Commuter train triggers 4-impulse clickety-clack noise bursts on the existing lazy train branch
  const sourcesBeforeClack = env.createdSources.length;
  env.ctx.currentTime += 0.5;
  audio.update({
    ...baseFrame,
    train: { presence: 0.85, distM: 40, speedMps: 18, pan: 0.3, kind: 'commuter', elevated: false, radialVel: 0 },
  });
  assert.equal(env.createdOscs.length, 1, 'train branch is reused without extra oscillators');
  assert.equal(env.createdSources.length - sourcesBeforeClack, 4, 'commuter fires 4-impulse clickety-clack');
});

test('global voice cap (MAX_ONE_SHOT_VOICES = 14) caps ambient voices at 10 while reserving 4 slots for flight/UI SFX', async (t) => {
  assert.equal(MAX_ONE_SHOT_VOICES, 14);
  const env = createInstrumentedAudioEnv();
  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: env.AudioContext };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());
  audio.unlock();
  await waitForBaseHydration(env);

  const baseFrame = {
    dt: 0.016, aglM: 40, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.5,
    flying: false, vehicle: 'eagle',
    roadProximity: 0.1,
  };
  const baseSources = env.createdSources.length;

  // Fire crossing strikes rapidly without letting onended fire -> caps ambient one-shots at 10 (MAX - 4)
  for (let i = 0; i < 6; i++) {
    env.ctx.currentTime += 0.6;
    audio.update({
      ...baseFrame,
      crossing: { active: true, intensity: 0.9, distM: 20, pan: 0, isTram: false },
    });
  }
  const ambientVoices = env.createdOscs.length + (env.createdSources.length - baseSources);
  assert.equal(ambientVoices, MAX_ONE_SHOT_VOICES - 4, 'ambient one-shots stop cleanly at 10 voices');

  // Reserved 4 SFX slots MUST still allow flight/UI SFX to fire (playCameraClick = 1 noise + 1 osc = 2 voices each)
  audio.playCameraClick();
  audio.playCameraClick();
  audio.playCameraClick(); // 3rd call exceeds 14 -> capped!
  const totalVoices = env.createdOscs.length + (env.createdSources.length - baseSources);
  assert.equal(totalVoices, MAX_ONE_SHOT_VOICES, 'SFX use the 4 reserved slots and hard-cap total voices at 14');

  // Releasing finished voices via onended frees slots for new audio
  for (const osc of env.createdOscs) osc.onended?.();
  for (let i = baseSources; i < env.createdSources.length; i++) env.createdSources[i].onended?.();

  const beforeReopen = env.createdOscs.length;
  audio.playCameraClick();
  assert.equal(env.createdOscs.length, beforeReopen + 1, 'released voice slots allow subsequent SFX to play');
});

test('lazy traffic, leaf rustle, summer cicada bed, and 4-season wildlife synthesize cleanly with zero idle oscillators', async (t) => {
  const env = createInstrumentedAudioEnv();
  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: env.AudioContext };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());
  audio.unlock();
  await waitForBaseHydration(env);

  const baseSources = env.createdSources.length;

  // 1. Traffic swoosh wires lazily (1 looped pink-noise bed, 0 oscillators)
  audio.update({
    dt: 0.016, aglM: 35, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.8,
    flying: false, vehicle: 'eagle',
    roadProximity: 0.8,
    carPass: { strength: 0.75, pan: -0.35, speedMps: 14, isBus: true },
  });
  assert.equal(env.createdOscs.length, 0, 'traffic swoosh uses 0 oscillators');
  assert.equal(env.createdSources.length, baseSources + 1, 'traffic branch adds 1 looped pink noise source');

  // 2. Forest leaf rustle + summer daytime cicada bed wire lazily with 0 oscillators
  audio.update({
    dt: 0.016, aglM: 35, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.1,
    forestFactor: 0.85, mountainFactor: 0.4, sunAltDeg: 45, clockHour: 13,
    seasons: { spring: 0, summer: 1, autumn: 0, winter: 0 },
    flying: false, vehicle: 'eagle',
    roadProximity: 0,
  });
  assert.equal(env.createdOscs.length, 0, 'leaf rustle and cicada bed use 0 oscillators');
  assert.equal(env.createdSources.length, baseSources + 3, 'leaf rustle + cicada bed each add 1 looped noise source');

  // 3. Advancing time triggers summer daytime minmin-zemi (2 oscillators)
  env.ctx.currentTime += 12;
  audio.update({
    dt: 0.016, aglM: 35, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.1,
    forestFactor: 0.85, mountainFactor: 0.4, sunAltDeg: 45, clockHour: 13,
    seasons: { spring: 0, summer: 1, autumn: 0, winter: 0 },
    flying: false, vehicle: 'eagle',
    roadProximity: 0,
  });
  assert.ok(env.createdOscs.length >= 2, 'summer daytime spawns minmin-zemi call');
  for (const osc of env.createdOscs) osc.onended?.();

  // 4. Summer dusk triggers Kyoto higurashi ("カナカナカナ...")
  const beforeHigurashi = env.createdOscs.length;
  env.ctx.currentTime += 12;
  audio.update({
    dt: 0.016, aglM: 35, nightFactor: 0.2, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.1,
    forestFactor: 0.85, mountainFactor: 0.4, sunAltDeg: 4, clockHour: 18.5,
    seasons: { spring: 0, summer: 1, autumn: 0, winter: 0 },
    flying: false, vehicle: 'eagle',
    roadProximity: 0,
  });
  assert.equal(env.createdOscs.length - beforeHigurashi, 2, 'summer dusk spawns 2-voice higurashi phrase');
  for (const osc of env.createdOscs) osc.onended?.();

  // 5. Spring morning forest triggers uguisu / spring bird song
  const beforeSpring = env.createdOscs.length;
  env.ctx.currentTime += 12;
  audio.update({
    dt: 0.016, aglM: 35, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.1,
    forestFactor: 0.9, mountainFactor: 0.4, sunAltDeg: 22, clockHour: 7,
    seasons: { spring: 1, summer: 0, autumn: 0, winter: 0 },
    flying: false, vehicle: 'eagle',
    roadProximity: 0,
  });
  assert.ok(env.createdOscs.length - beforeSpring >= 2, 'spring morning triggers uguisu or melodic songbird');
  for (const osc of env.createdOscs) osc.onended?.();

  // 6. Autumn night triggers suzumushi / koorogi
  const beforeAutumn = env.createdOscs.length;
  env.ctx.currentTime += 12;
  audio.update({
    dt: 0.016, aglM: 35, nightFactor: 0.85, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.1,
    forestFactor: 0.85, mountainFactor: 0.4, sunAltDeg: -12, clockHour: 21,
    seasons: { spring: 0, summer: 0, autumn: 1, winter: 0 },
    flying: false, vehicle: 'eagle',
    roadProximity: 0,
  });
  // First autumn frame arms nextCricketAt; advance time to fire the call
  env.ctx.currentTime += 12;
  audio.update({
    dt: 0.016, aglM: 35, nightFactor: 0.85, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.1,
    forestFactor: 0.85, mountainFactor: 0.4, sunAltDeg: -12, clockHour: 21,
    seasons: { spring: 0, summer: 0, autumn: 1, winter: 0 },
    flying: false, vehicle: 'eagle',
    roadProximity: 0,
  });
  assert.ok(env.createdOscs.length - beforeAutumn >= 2, 'autumn night triggers suzumushi or night cricket');

  // 7. Boundary flicker on crossing active/inactive must NOT machine-gun bell strikes faster than strikeIntervalSec.
  for (const osc of env.createdOscs) osc.onended?.();
  const beforeCrossing = env.createdOscs.length;
  env.ctx.currentTime += 2;
  for (let i = 0; i < 6; i++) {
    // Alternate active and inactive every 30 ms (< 0.48 s bell cadence) in winter city (no bird/insect one-shots)
    env.ctx.currentTime += 0.03;
    audio.update({
      dt: 0.03, aglM: 10, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0, urbanFactor: 0.95,
      forestFactor: 0, seasons: { spring: 0, summer: 0, autumn: 0, winter: 1 },
      crossing: { active: i % 2 === 0, intensity: i % 2 === 0 ? 0.8 : 0, distM: 35, pan: 0, isTram: false },
      flying: false, vehicle: 'eagle',
    });
  }
  // Only ONE bell strike (4 oscillators) should have fired across the 180 ms flicker window!
  assert.equal(env.createdOscs.length - beforeCrossing, 4, 'rapid crossing threshold flicker must rate-limit bell strikes');

  // 8. NaN inputs must never propagate to Web Audio params or throw.
  assert.doesNotThrow(() => {
    audio.update({
      dt: 0.016, aglM: NaN, nightFactor: NaN, rainIntensity: NaN, snowIntensity: NaN, stormFlash: NaN, urbanFactor: NaN,
      train: { presence: NaN, distM: NaN, speedMps: NaN, pan: NaN, kind: 'commuter', elevated: false, radialVel: NaN },
      crossing: { active: true, intensity: NaN, distM: NaN, pan: NaN, isTram: false },
      flying: false, vehicle: 'eagle',
    });
  });
});

test('adjustSeasonsForLocation keeps Kyoto exact while adapting Okinawa, Hokkaido, and Mt. Fuji summit', () => {
  // Kyoto baseline (35.01°N, 50 m) is exact identity
  const kyotoWinter = adjustSeasonsForLocation({ spring: 0, summer: 0, autumn: 0, winter: 1 }, 35.01, 50);
  assert.deepEqual(kyotoWinter, { spring: 0, summer: 0, autumn: 0, winter: 1 });
  const kyotoSummer = adjustSeasonsForLocation({ spring: 0, summer: 0.8, autumn: 0.2, winter: 0 }, 35.01, 50);
  assert.deepEqual(kyotoSummer, { spring: 0, summer: 0.8, autumn: 0.2, winter: 0 });

  // Okinawa winter (26.2°N, 2 m): zero Kyoto winter snow-hush, warm coastal spring balance
  const okinawaWinter = adjustSeasonsForLocation({ spring: 0, summer: 0, autumn: 0, winter: 1 }, 26.2, 2);
  assert.equal(okinawaWinter.winter, 0, 'Okinawa must suppress Kyoto winter snow-hush completely');
  assert.ok(okinawaWinter.spring > 0.5, 'Okinawa winter shifts into warm mild coastal ambience');

  // Okinawa summer (26.2°N, 5 m): stronger summer cicada presence
  const okinawaSummer = adjustSeasonsForLocation({ spring: 0, summer: 0.75, autumn: 0, winter: 0 }, 26.2, 5);
  assert.ok(okinawaSummer.summer > 0.75);

  // Hokkaido winter (43.0°N, 35 m): amplifies crisp winter hush & cools summer
  const hokkaidoWinter = adjustSeasonsForLocation({ spring: 0, summer: 0, autumn: 0, winter: 0.7 }, 43.0, 35);
  assert.ok(hokkaidoWinter.winter > 0.9, 'Hokkaido amplifies winter intensity');
  const hokkaidoSummer = adjustSeasonsForLocation({ spring: 0, summer: 0.8, autumn: 0, winter: 0 }, 43.0, 35);
  assert.ok(hokkaidoSummer.summer < 0.65, 'Hokkaido keeps cooler summer air');

  // Mt. Fuji summit (3,776 m) in summer: zero lowland summer/spring/autumn, shifts to alpine winter air
  const fujiSummer = adjustSeasonsForLocation({ spring: 0, summer: 1, autumn: 0, winter: 0 }, 35.36, 3776);
  assert.equal(fujiSummer.summer, 0, 'Mt. Fuji summit suppresses lowland summer cicadas completely');
  assert.equal(fujiSummer.spring, 0);
  assert.equal(fujiSummer.autumn, 0);
  assert.ok(fujiSummer.winter >= 0.8);

  // Zero-GC scratch target mutates in place and returns same object reference
  const scratch = { spring: 0, summer: 0, autumn: 0, winter: 0 };
  const ret = adjustSeasonsForLocation({ spring: 0, summer: 0, autumn: 0, winter: 1 }, 26.2, 2, scratch);
  assert.strictEqual(ret, scratch);
  assert.equal(scratch.winter, 0);
});

test('nationwide ambient & seasonal params cover Okinawa beach, Mt. Fuji summit, Hokkaido winter, lakes, and airports', () => {
  // 1. Okinawa beach in winter: zero winter snow hush, strong coastal surf & foam, warm breeze, low city hum
  const okinawaBeachAmb = computeAmbientAudioParams({
    aglM: 18, nightFactor: 0, rainIntensity: 0, snowIntensity: 0.8,
    urbanFactor: 0.03, coastSurfFactor: 0.8, oceanFactor: 0.4,
    groundY: 2, latDeg: 26.2, winterFactor: 1,
    flying: false, vehicle: 'eagle',
  });
  assert.equal(okinawaBeachAmb.winterHush, 0, 'Okinawa winter beach must have zero winter snow-hush');
  assert.ok((okinawaBeachAmb.surfSwellGain ?? 0) > 0.06);
  assert.ok((okinawaBeachAmb.surfFoamGain ?? 0) > 0.03);
  assert.equal(okinawaBeachAmb.lakeShimmerGain, 0);
  assert.equal(okinawaBeachAmb.alpineWindGain, 0);
  assert.equal(okinawaBeachAmb.airportHumGain, 0);

  // Okinawa summer cicadas are stronger than Kyoto summer cicadas
  const kyotoSummer = computeSeasonalAudioParams({
    aglM: 25, nightFactor: 0, sunAltDeg: 45, clockHour: 13,
    rainIntensity: 0, snowIntensity: 0, forestFactor: 0.6, mountainFactor: 0.2, urbanFactor: 0.1,
    flying: false, vehicle: 'eagle', spring: 0, summer: 0.8, autumn: 0, winter: 0,
    groundY: 50, latDeg: 35.01,
  });
  const okinawaSummer = computeSeasonalAudioParams({
    aglM: 25, nightFactor: 0, sunAltDeg: 45, clockHour: 13,
    rainIntensity: 0, snowIntensity: 0, forestFactor: 0.6, mountainFactor: 0.2, urbanFactor: 0.1,
    flying: false, vehicle: 'eagle', spring: 0, summer: 0.8, autumn: 0, winter: 0,
    groundY: 10, latDeg: 26.2,
  });
  assert.ok(okinawaSummer.cicadaBedGain > kyotoSummer.cicadaBedGain, 'Okinawa summer cicadas are stronger than Kyoto');

  // 2. Mt. Fuji summit (3,776 m) in summer: hollow alpine wind active, zero leaf rustle, zero cicadas
  const fujiAmb = computeAmbientAudioParams({
    aglM: 45, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0, forestFactor: 0, mountainFactor: 1, alpineWindFactor: 1,
    groundY: 3776, latDeg: 35.36, flying: false, vehicle: 'eagle',
  });
  const fujiSeasonal = computeSeasonalAudioParams({
    aglM: 45, nightFactor: 0, sunAltDeg: 55, clockHour: 13,
    rainIntensity: 0, snowIntensity: 0, forestFactor: 0, mountainFactor: 1, urbanFactor: 0,
    flying: false, vehicle: 'eagle', spring: 0, summer: 1, autumn: 0, winter: 0,
    groundY: 3776, latDeg: 35.36,
  });
  assert.ok((fujiAmb.alpineWindGain ?? 0) > 0.06, 'Mt. Fuji summit drives hollow alpine ridge wind');
  assert.ok((fujiAmb.alpineWindQ ?? 0) > 3.0);
  assert.equal(fujiAmb.natureFactor, 0);
  assert.equal(fujiSeasonal.leafGain, 0, 'barren Mt. Fuji summit above 2,200 m has zero foliage leaf rustle');
  assert.equal(fujiSeasonal.cicadaBedGain, 0, 'Mt. Fuji summit has zero cicadas in summer');
  assert.equal(fujiSeasonal.dayCicadaWeight, 0);
  assert.equal(fujiSeasonal.higurashiWeight, 0);
  assert.equal(fujiSeasonal.uguisuWeight, 0);

  // 3. Hokkaido winter field: amplified winter hush compared to Kyoto at identical raw winter/snow
  const kyotoWinterAmb = computeAmbientAudioParams({
    aglM: 25, nightFactor: 0, rainIntensity: 0, snowIntensity: 0.4,
    urbanFactor: 0.05, groundY: 50, latDeg: 35.01, winterFactor: 0.75,
    flying: false, vehicle: 'eagle',
  });
  const hokkaidoWinterAmb = computeAmbientAudioParams({
    aglM: 25, nightFactor: 0, rainIntensity: 0, snowIntensity: 0.4,
    urbanFactor: 0.05, groundY: 35, latDeg: 43.06, winterFactor: 0.75,
    flying: false, vehicle: 'eagle',
  });
  assert.ok((hokkaidoWinterAmb.winterHush ?? 0) > (kyotoWinterAmb.winterHush ?? 0));

  // 4. Inland lake shimmer (Lake Kawaguchi / Lake Biwa): rippling shimmer with zero ocean surf
  const lakeAmb = computeAmbientAudioParams({
    aglM: 20, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.05, waterFactor: 0.9, lakeFactor: 0.9, coastSurfFactor: 0,
    flying: false, vehicle: 'eagle',
  });
  assert.ok((lakeAmb.lakeShimmerGain ?? 0) > 0.02);
  assert.equal(lakeAmb.surfSwellGain, 0);
  assert.equal(lakeAmb.surfFoamGain, 0);

  // 5. Haneda Airport apron ambience & cockpit attenuation
  const hanedaExplore = computeAmbientAudioParams({
    aglM: 30, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.4, airportFactor: 0.95,
    flying: false, vehicle: 'eagle',
  });
  const hanedaCockpit = computeAmbientAudioParams({
    aglM: 15, nightFactor: 0, rainIntensity: 0, snowIntensity: 0,
    urbanFactor: 0.4, airportFactor: 0.95,
    flying: true, vehicle: 'airliner', airlinerCockpit: true,
  });
  assert.ok((hanedaExplore.airportHumGain ?? 0) > 0.04);
  assert.ok((hanedaExplore.airportJetWeight ?? 0) > 0.5);
  assert.ok(
    (hanedaCockpit.airportHumGain ?? 0) < (hanedaExplore.airportHumGain ?? 0) * 0.25,
    'airliner cockpit heavily attenuates external apron hum so it does not fight 787 engines',
  );
  assert.equal(hanedaCockpit.airportJetWeight, 0, 'distant airport jet spools stay silent while flying the airliner');
});

test('lazy nationwide branches (coastal surf, lake, alpine wind, airport, eagle thermal) stay zero-CPU when inactive and wire lazily on demand', async (t) => {
  const env = createInstrumentedAudioEnv();
  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: env.AudioContext };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());
  audio.unlock();
  await waitForBaseHydration(env);

  const baseSources = env.createdSources.length;
  const calmBase = {
    dt: 0.016, aglM: 30, nightFactor: 0, rainIntensity: 0, snowIntensity: 0, stormFlash: 0,
    urbanFactor: 0.5, forestFactor: 0, mountainFactor: 0,
    coastSurfFactor: 0, lakeFactor: 0, alpineWindFactor: 0, airportFactor: 0,
    roadProximity: 0, flying: false, vehicle: 'eagle',
  };

  // Sub-threshold nationwide cues create ZERO nodes
  audio.update(calmBase);
  assert.equal(env.createdSources.length, baseSources, 'inactive coastal/lake/alpine/airport branches stay unbuilt');
  assert.equal(env.createdOscs.length, 0);

  // 1. Coastal surf wires lazily (2 looped noise sources: pink swell + white foam, 0 oscillators)
  audio.update({ ...calmBase, coastSurfFactor: 0.75, oceanFactor: 0.4, groundY: 2, latDeg: 26.2 });
  assert.equal(env.createdSources.length, baseSources + 2, 'coastal surf adds swell + foam noise beds');
  assert.equal(env.createdOscs.length, 0);

  // 2. Inland lake shimmer wires lazily (1 looped noise source, 0 oscillators)
  audio.update({ ...calmBase, lakeFactor: 0.85, waterFactor: 0.85 });
  assert.equal(env.createdSources.length, baseSources + 3, 'inland lake adds 1 shimmer bed');
  assert.equal(env.createdOscs.length, 0);

  // 3. Alpine ridge wind wires lazily (1 looped noise source, 0 oscillators)
  audio.update({ ...calmBase, alpineWindFactor: 0.95, groundY: 3776, urbanFactor: 0 });
  assert.equal(env.createdSources.length, baseSources + 4, 'alpine wind adds 1 hollow band-pass bed');
  assert.equal(env.createdOscs.length, 0);

  // 4. Airport apron wires lazily (1 looped noise source, 0 persistent oscillators) + distant jet spool after timer
  audio.update({ ...calmBase, airportFactor: 0.9 });
  assert.equal(env.createdSources.length, baseSources + 5, 'airport apron adds 1 warm low-pass bed');
  assert.equal(env.createdOscs.length, 0);
  // Advance past distant jet spool cadence to trigger occasional jet spool one-shot
  env.ctx.currentTime += 25;
  audio.update({ ...calmBase, airportFactor: 0.9 });
  assert.ok(env.createdSources.length >= baseSources + 6, 'airport triggers occasional distant filtered jet spool');
  for (const osc of env.createdOscs) osc.onended?.();
  for (let i = baseSources + 5; i < env.createdSources.length; i++) env.createdSources[i].onended?.();

  // 5. Eagle thermal lift shimmer wires lazily (1 looped white-noise bed, 0 oscillators)
  const sourcesBeforeThermal = env.createdSources.length;
  const oscsBeforeThermal = env.createdOscs.length;
  audio.update({
    ...calmBase,
    flying: true,
    vehicle: 'eagle',
    eagle: {
      phase: 'flying', speed: 24, vy: 2.5, bankDeg: 10, boostBlend: 0,
      flapPhase: 0, flapAmp: 0, diveTuck: 0, spreadBrake: 0, thermalLift: 1.8, cloudVeil: 0,
    },
  });
  assert.equal(env.createdSources.length, sourcesBeforeThermal + 1, 'eagle thermal shimmer adds 1 filtered noise bed');
  assert.equal(env.createdOscs.length, oscsBeforeThermal, 'eagle thermal shimmer uses zero oscillators');
});

test('looped pink and white noise beds use long incommensurate seamless buffers with staggered start offsets', async (t) => {
  const buffers = [];
  const startCalls = [];
  const makeParam = (v = 0) => ({
    value: v,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
    setTargetAtTime() {},
  });
  class SeamlessCheckAudioContext {
    sampleRate = 48000;
    currentTime = 1;
    state = 'running';
    destination = {};
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createGain() { return { gain: makeParam(0), connect() {}, disconnect() {} }; }
    createBiquadFilter() { return { type: 'lowpass', frequency: makeParam(440), Q: makeParam(1), connect() {}, disconnect() {} }; }
    createDynamicsCompressor() {
      return {
        threshold: makeParam(-6), knee: makeParam(16), ratio: makeParam(4),
        attack: makeParam(0.008), release: makeParam(0.16), connect() {},
      };
    }
    createStereoPanner() { return { pan: makeParam(0), connect() {}, disconnect() {} }; }
    createBuffer(_ch, len, sr = this.sampleRate) {
      const arr = new Float32Array(len);
      const buf = { length: len, duration: len / sr, getChannelData: () => arr };
      buffers.push(buf);
      return buf;
    }
    createBufferSource() {
      const node = {
        buffer: null,
        loop: false,
        playbackRate: makeParam(1),
        connect() {},
        start(...args) { startCalls.push(args); },
        stop() {},
        disconnect() {},
      };
      return node;
    }
    createOscillator() { return { type: 'sine', frequency: makeParam(440), connect() {}, start() {}, stop() {}, disconnect() {} }; }
  }

  const origWindow = globalThis.window;
  globalThis.window = { AudioContext: SeamlessCheckAudioContext };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  });

  const audio = createHeroAudio('on');
  t.after(() => audio.dispose());
  audio.unlock();

  const deadline = Date.now() + 1000;
  while (startCalls.length < 4 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(buffers.length, 2, 'must synthesize exactly pink and white base buffers');
  const [pink, white] = buffers;
  assert.ok(pink.duration >= 4.5, `pink buffer must be >= 4.5 s to avoid audible periodicity, got ${pink.duration}`);
  assert.ok(white.duration >= 3.0, `white buffer must be >= 3.0 s to avoid audible periodicity, got ${white.duration}`);

  // Verify true overlap-add seamlessness: boundary jump must be within normal interior step stats & zero -3 dB dip
  for (const [name, buf] of [['pink', pink], ['white', white]]) {
    const d = buf.getChannelData(0);
    let stepSum = 0;
    let sqSum = 0;
    for (let i = 1; i < d.length; i++) {
      stepSum += Math.abs(d[i] - d[i - 1]);
      sqSum += d[i] * d[i];
    }
    const meanStep = stepSum / (d.length - 1);
    const rmsAll = Math.sqrt(sqSum / d.length);
    const seamJump = Math.abs(d[d.length - 1] - d[0]);
    assert.ok(
      seamJump <= meanStep * 4.0,
      `${name} wrap discontinuity (${seamJump.toFixed(4)}) must stay within normal sample steps (mean ${meanStep.toFixed(4)})`,
    );

    // 100 ms window right at loop wrap [0..100ms) must stay within +-22% of overall RMS (no -3 dB dip)
    const win = Math.floor(0.1 * 48000);
    let win0Sq = 0;
    let winEndSq = 0;
    for (let k = 0; k < win; k++) {
      win0Sq += d[k] * d[k];
      winEndSq += d[d.length - win + k] * d[d.length - win + k];
    }
    const rms0 = Math.sqrt(win0Sq / win);
    const rmsEnd = Math.sqrt(winEndSq / win);
    assert.ok(
      Math.abs(rms0 / rmsAll - 1) < 0.22 && Math.abs(rmsEnd / rmsAll - 1) < 0.22,
      `${name} loop ends must maintain flat RMS without seam dip (rms0=${rms0.toFixed(4)}, rmsEnd=${rmsEnd.toFixed(4)}, all=${rmsAll.toFixed(4)})`,
    );
  }

  // Base beds must start at distinct staggered offsets (never phase-locked at 0)
  const offsets = startCalls.slice(0, 4).map((args) => args[1] ?? 0);
  const uniqueOffsets = new Set(offsets.map((o) => o.toFixed(3)));
  assert.equal(uniqueOffsets.size, 4, `all 4 base noise beds must use staggered offsets, got ${offsets}`);
});
