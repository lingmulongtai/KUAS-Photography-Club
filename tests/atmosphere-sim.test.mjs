import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEATHER_SCALE,
  compassLabel,
  createAtmosphereSim,
  formatAtmosphereSummary,
} from '../src/scripts/hero/atmosphere-sim.ts';
import {
  LOWEST_CLOUD_BASE,
  cloudWeather,
  liveCloudWeather,
  manualCloudWeather,
} from '../src/scripts/hero/cloud-weather.ts';
import {
  buildLiveKyotoWeather,
  parseJmaAmedasPoint,
} from '../src/lib/jma-weather.ts';
import {
  buildOpenMeteoUrl,
  parseOpenMeteoResponse,
} from '../src/scripts/hero/live-weather.ts';

function assertSnapshotFinite(snap) {
  assert.ok(Number.isFinite(snap.pressureHpa));
  assert.ok(Number.isFinite(snap.pressureTrendHpaPerHr));
  assert.ok(Number.isFinite(snap.humidityPct));
  assert.ok(Number.isFinite(snap.windMs));
  assert.ok(Number.isFinite(snap.windFromDeg));
  assert.ok(Number.isFinite(snap.convectPhase));
  for (const v of [...snap.windVec, ...snap.windDir, ...snap.windOffset, ...snap.thermo]) {
    assert.ok(Number.isFinite(v), `expected finite vector value, got ${v}`);
  }
  for (const [k, v] of Object.entries(snap.slab)) {
    assert.ok(Number.isFinite(v), `expected finite slab.${k}, got ${v}`);
  }
}

test('incremental wind integration has zero teleport on 180° flip, exact scrub reversal, and exact freeze at dSec=0', () => {
  const sim = createAtmosphereSim(101);
  const baseWeather = cloudWeather(101, 'spring');
  sim.setOverride({ windMs: 3.0, windFromDeg: 270 }); // West wind -> blows East (+x, 0)

  // First step even at large cloudSeconds starts at [0, 0] with zero jump
  const s0 = sim.step({
    cloudSeconds: 50_000,
    jstMinutes: 720,
    climate: 'spring',
    category: 'partly-cloudy',
    baseWeather,
    liveWeather: null,
  });
  assert.deepEqual(s0.windOffset, [0, 0]);
  assert.equal(s0.convectPhase, 0);
  assert.ok(Math.abs(s0.windDir[0] - 1) < 1e-9 && Math.abs(s0.windDir[1]) < 1e-9);
  assert.ok(Math.abs(s0.windVec[0] - 3.0 * WEATHER_SCALE) < 1e-12);

  // Advance 10 s Eastward
  const s1 = sim.step({
    cloudSeconds: 50_010,
    jstMinutes: 720,
    climate: 'spring',
    category: 'partly-cloudy',
    baseWeather,
    liveWeather: null,
  });
  assert.ok(Math.abs(s1.windOffset[0] - 3.0 * WEATHER_SCALE * 10) < 1e-12);
  assert.ok(Math.abs(s1.windOffset[1]) < 1e-12);

  // Flip wind 180° (East wind 90° -> blows West -x) and boost speed to 12 m/s at cloudSeconds = 50_010
  // Step with dSec = 0 must freeze displacement completely (zero teleport!)
  sim.setOverride({ windMs: 12.0, windFromDeg: 90 });
  const sFlipFrozen = sim.step({
    cloudSeconds: 50_010,
    jstMinutes: 720,
    climate: 'spring',
    category: 'partly-cloudy',
    baseWeather,
    liveWeather: null,
  });
  assert.deepEqual(sFlipFrozen.windOffset, s1.windOffset);
  assert.equal(sFlipFrozen.convectPhase, s1.convectPhase);
  assert.ok(Math.abs(sFlipFrozen.windDir[0] - (-1)) < 1e-9 && Math.abs(sFlipFrozen.windDir[1]) < 1e-9);

  // Next frame (+1/60 s): displacement moves ONLY by new windVec * dt, never by 50010 * deltaWind
  const dt = 1 / 60;
  const sFlipNext = sim.step({
    cloudSeconds: 50_010 + dt,
    jstMinutes: 720,
    climate: 'spring',
    category: 'partly-cloudy',
    baseWeather,
    liveWeather: null,
  });
  const stepDist = Math.hypot(
    sFlipNext.windOffset[0] - s1.windOffset[0],
    sFlipNext.windOffset[1] - s1.windOffset[1],
  );
  assert.ok(Math.abs(stepDist - 12.0 * WEATHER_SCALE * dt) < 1e-12, `no sky teleport on 180° flip, step=${stepDist}`);
  assert.ok(sFlipNext.windOffset[0] < s1.windOffset[0], 'flips cleanly to westward drift');

  // Exact reversal on negative dSec in auto (time-varying) mode
  const autoSim = createAtmosphereSim(202);
  const autoInit = autoSim.step({
    cloudSeconds: 0,
    jstMinutes: 600,
    climate: 'autumn',
    category: null,
    baseWeather,
    liveWeather: null,
  });
  assert.deepEqual(autoInit.windOffset, [0, 0]);
  assert.equal(autoInit.convectPhase, 0);

  for (let t = 60; t <= 600; t += 60) {
    autoSim.step({
      cloudSeconds: t,
      jstMinutes: 600 + t / 60,
      climate: 'autumn',
      category: null,
      baseWeather,
      liveWeather: null,
    });
  }
  let rev;
  for (let t = 540; t >= 0; t -= 60) {
    rev = autoSim.step({
      cloudSeconds: t,
      jstMinutes: 600 + t / 60,
      climate: 'autumn',
      category: null,
      baseWeather,
      liveWeather: null,
    });
  }
  assert.ok(Math.abs(rev.windOffset[0]) < 1e-12, `expected exact x reversal, got ${rev.windOffset[0]}`);
  assert.ok(Math.abs(rev.windOffset[1]) < 1e-12, `expected exact z reversal, got ${rev.windOffset[1]}`);
  assert.ok(Math.abs(rev.convectPhase) < 1e-12, `expected exact convectPhase reversal, got ${rev.convectPhase}`);

  // North wind (from 0°) blows South ([0, +1]) and windMs = 0 still preserves windDir
  sim.setOverride({ windMs: 0, windFromDeg: 0 });
  const calmNorth = sim.step({
    cloudSeconds: 50_020,
    jstMinutes: 720,
    climate: 'spring',
    category: 'clear',
    baseWeather,
    liveWeather: null,
  });
  assert.ok(Math.abs(calmNorth.windDir[0]) < 1e-9 && Math.abs(calmNorth.windDir[1] - 1) < 1e-9);
  assert.deepEqual(calmNorth.windVec, [0, 0]);

  // resetDisplacement zeroes offset and convectPhase without jump
  sim.resetDisplacement();
  const afterReset = sim.step({
    cloudSeconds: 99_999,
    jstMinutes: 720,
    climate: 'spring',
    category: 'clear',
    baseWeather,
    liveWeather: null,
  });
  assert.deepEqual(afterReset.windOffset, [0, 0]);
  assert.equal(afterReset.convectPhase, 0);
});

test('baseline winds are calm and realistic (~2-4 m/s) with mean(winter) > mean(summer) across cloudWeather & atmosphereSim', () => {
  const sampleCloud = (climate) =>
    Array.from({ length: 120 }, (_, i) => cloudWeather(i * 7919 + 17, climate));

  const meanSpeed = (arr) => arr.reduce((sum, w) => sum + Math.hypot(w.wind[0], w.wind[1]), 0) / arr.length;
  const springMean = meanSpeed(sampleCloud('spring'));
  const summerMean = meanSpeed(sampleCloud('summer'));
  const winterMean = meanSpeed(sampleCloud('winter'));

  // Calmer than old 0.0006..0.0010 spring range (mean 0.0008), now centered around 0.00034 (~3.1 m/s)
  assert.ok(springMean >= 0.00024 && springMean <= 0.00044, `spring mean ${springMean}`);
  assert.ok(summerMean >= 0.00016 && summerMean <= 0.00032, `summer mean ${summerMean}`);
  assert.ok(winterMean >= 0.00036 && winterMean <= 0.00058, `winter mean ${winterMean}`);
  assert.ok(winterMean > summerMean, 'winter jet stream remains faster than summer');

  // Same winter > summer ordering holds in atmosphereSim real m/s speeds
  const simMeanWindMs = (climate) => {
    let total = 0;
    for (let i = 0; i < 60; i++) {
      const seed = i * 997 + 13;
      const sim = createAtmosphereSim(seed);
      const snap = sim.step({
        cloudSeconds: 0,
        jstMinutes: 720,
        climate,
        category: null,
        baseWeather: cloudWeather(seed, climate),
        liveWeather: null,
      });
      total += snap.windMs;
    }
    return total / 60;
  };
  const simSummer = simMeanWindMs('summer');
  const simWinter = simMeanWindMs('winter');
  assert.ok(simWinter > simSummer, `expected winter wind (${simWinter.toFixed(2)}) > summer (${simSummer.toFixed(2)})`);
  assert.ok(simSummer >= 1.2 && simSummer <= 4.5, `summer serene wind ${simSummer.toFixed(2)} m/s`);
});

test('thermodynamic monotonicity: low pressure + high humidity strictly grows clouds and lowers LCL vs high pressure + dry air', () => {
  const baseWeather = manualCloudWeather('partly-cloudy', 42, 'spring');
  const stepWith = (pressureHpa, humidityPct) => {
    const sim = createAtmosphereSim(42);
    sim.setOverride({ pressureHpa, humidityPct, windMs: 2.5, windFromDeg: 270 });
    return sim.step({
      cloudSeconds: 100,
      jstMinutes: 780, // 13:00 JST
      climate: 'spring',
      category: 'partly-cloudy',
      baseWeather,
      liveWeather: null,
    });
  };

  const lowHumid = stepWith(994, 90);
  const neutral = stepWith(1013.25, 58);
  const highDry = stepWith(1031, 28);

  for (const s of [lowHumid, neutral, highDry]) {
    assertSnapshotFinite(s);
    assert.ok(s.slab.baseOffsetM >= -340 && s.slab.baseOffsetM <= 360);
    assert.ok(s.slab.depthScale >= 0.58 && s.slab.depthScale <= 1.55);
    assert.ok(s.slab.coverDelta >= -0.22 && s.slab.coverDelta <= 0.18);
    assert.ok(s.slab.clearDelta >= -0.28 && s.slab.clearDelta <= 0.28);
    assert.ok(s.slab.cirrusDelta >= -0.20 && s.slab.cirrusDelta <= 0.32);
    assert.ok(s.slab.altoDelta >= -0.18 && s.slab.altoDelta <= 0.26);
  }

  // Strictly monotonic formationBias, verticalGrowth, depthScale, coverDelta, cirrusDelta, altoDelta
  assert.ok(lowHumid.thermo[0] > neutral.thermo[0] && neutral.thermo[0] > highDry.thermo[0], 'formationBias monotonic');
  assert.ok(lowHumid.thermo[1] > neutral.thermo[1] && neutral.thermo[1] > highDry.thermo[1], 'verticalGrowth monotonic');
  assert.ok(lowHumid.slab.depthScale > neutral.slab.depthScale && neutral.slab.depthScale > highDry.slab.depthScale, 'depthScale monotonic');
  assert.ok(lowHumid.slab.coverDelta > neutral.slab.coverDelta && neutral.slab.coverDelta > highDry.slab.coverDelta, 'coverDelta monotonic');
  assert.ok(lowHumid.slab.cirrusDelta > neutral.slab.cirrusDelta && neutral.slab.cirrusDelta > highDry.slab.cirrusDelta, 'cirrusDelta monotonic');
  assert.ok(lowHumid.slab.altoDelta > neutral.slab.altoDelta && neutral.slab.altoDelta > highDry.slab.altoDelta, 'altoDelta monotonic');

  // Strictly monotonic evapRate, baseOffsetM, clearDelta (lower in low-P humid air)
  assert.ok(lowHumid.thermo[2] < neutral.thermo[2] && neutral.thermo[2] < highDry.thermo[2], 'evapRate monotonic');
  assert.ok(lowHumid.slab.baseOffsetM < neutral.slab.baseOffsetM && neutral.slab.baseOffsetM < highDry.slab.baseOffsetM, 'baseOffsetM lowers LCL');
  assert.ok(lowHumid.slab.clearDelta < neutral.slab.clearDelta && neutral.slab.clearDelta < highDry.slab.clearDelta, 'clearDelta monotonic');

  // Auto coupling: lowering pressure alone raises humidity and strengthens wind vs high pressure
  const lowAuto = createAtmosphereSim(77);
  lowAuto.setOverride({ pressureHpa: 995 });
  const highAuto = createAtmosphereSim(77);
  highAuto.setOverride({ pressureHpa: 1030 });
  const sLowAuto = lowAuto.step({ cloudSeconds: 0, jstMinutes: 720, climate: 'spring', category: 'partly-cloudy', baseWeather, liveWeather: null });
  const sHighAuto = highAuto.step({ cloudSeconds: 0, jstMinutes: 720, climate: 'spring', category: 'partly-cloudy', baseWeather, liveWeather: null });
  assert.ok(sLowAuto.humidityPct > sHighAuto.humidityPct, 'inverse pressure-humidity coupling');
  assert.ok(sLowAuto.windMs > sHighAuto.windMs, 'low pressure strengthens wind, high pressure calms it');

  // Diurnal humidity cycle: dawn (05:30) moister than mid-afternoon (14:30) at identical pressure
  const diurnalSim = createAtmosphereSim(88);
  diurnalSim.setOverride({ pressureHpa: 1014 });
  const dawn = diurnalSim.step({ cloudSeconds: 0, jstMinutes: 330, climate: 'spring', category: 'partly-cloudy', baseWeather, liveWeather: null });
  const aft = diurnalSim.step({ cloudSeconds: 0, jstMinutes: 870, climate: 'spring', category: 'partly-cloudy', baseWeather, liveWeather: null });
  assert.ok(dawn.humidityPct - aft.humidityPct > 12, `dawn (${dawn.humidityPct.toFixed(1)}%) should be much moister than 14:30 (${aft.humidityPct.toFixed(1)}%)`);
});

test('independent convectPhase advances vigorously under calm humid low pressure (windMs = 0.5)', () => {
  const baseWeather = manualCloudWeather('partly-cloudy', 99, 'summer');

  const calmStormy = createAtmosphereSim(99);
  calmStormy.setOverride({ pressureHpa: 995, humidityPct: 90, windMs: 0.5, windFromDeg: 240 });
  calmStormy.step({ cloudSeconds: 0, jstMinutes: 810, climate: 'summer', category: 'partly-cloudy', baseWeather, liveWeather: null });
  const afterStormy = calmStormy.step({ cloudSeconds: 100, jstMinutes: 810, climate: 'summer', category: 'partly-cloudy', baseWeather, liveWeather: null });

  const calmDryHigh = createAtmosphereSim(99);
  calmDryHigh.setOverride({ pressureHpa: 1031, humidityPct: 28, windMs: 0.5, windFromDeg: 240 });
  calmDryHigh.step({ cloudSeconds: 0, jstMinutes: 180, climate: 'summer', category: 'clear', baseWeather, liveWeather: null });
  const afterDryHigh = calmDryHigh.step({ cloudSeconds: 100, jstMinutes: 180, climate: 'summer', category: 'clear', baseWeather, liveWeather: null });

  const stormyRate = afterStormy.convectPhase / 100;
  const dryHighRate = afterDryHigh.convectPhase / 100;
  assert.ok(stormyRate >= 1.8 && stormyRate <= 2.35, `expected vigorous convection at windMs=0.5, got rate=${stormyRate}`);
  assert.ok(dryHighRate >= 0.45 && dryHighRate < 0.8, `expected gentle convection in dry high night, got rate=${dryHighRate}`);
  assert.ok(stormyRate > dryHighRate * 2.5, 'convection rate must scale strongly with instability independent of wind speed');
});

test('compassLabel, formatAtmosphereSummary, override lifecycle, and edge NaN/Infinity safety', () => {
  assert.equal(compassLabel(0, false), '北');
  assert.equal(compassLabel(0, true), 'N');
  assert.equal(compassLabel(360, true), 'N');
  assert.equal(compassLabel(359, false), '北');
  assert.equal(compassLabel(-90, false), '西');
  assert.equal(compassLabel(-90, true), 'W');
  assert.equal(compassLabel(22.5, true), 'NNE');
  assert.equal(compassLabel(22.5, false), '北北東');
  assert.equal(compassLabel(135, false), '南東');
  assert.equal(compassLabel(292.5, true), 'WNW');
  assert.equal(compassLabel(Number.NaN, true), 'N');

  const sim = createAtmosphereSim(303);
  const baseWeather = manualCloudWeather('partly-cloudy', 303, 'spring');
  assert.equal(sim.step({ cloudSeconds: 0, jstMinutes: 720, climate: 'spring', category: null, baseWeather, liveWeather: null }).isManual, false);

  sim.setOverride({ pressureHpa: 1015, humidityPct: 60, windMs: 2.6, windFromDeg: 270 });
  const snap = sim.step({ cloudSeconds: 10, jstMinutes: 720, climate: 'spring', category: null, baseWeather, liveWeather: null });
  assert.equal(snap.isManual, true);
  assert.equal(formatAtmosphereSummary(snap, false), '1015 hPa · 湿度 60% · 西 2.6m/s');
  assert.equal(formatAtmosphereSummary(snap, true), '1015 hPa · 60% · W 2.6m/s');

  // Out-of-range override clamping + reset via setOverride(null)
  sim.setOverride({ pressureHpa: 900, humidityPct: 150, windMs: -5, windFromDeg: -45 });
  const ov = sim.getOverride();
  assert.equal(ov.pressureHpa, 985);
  assert.equal(ov.humidityPct, 98);
  assert.equal(ov.windMs, 0);
  assert.equal(ov.windFromDeg, 315);

  sim.setOverride(null);
  assert.deepEqual(sim.getOverride(), { pressureHpa: null, humidityPct: null, windMs: null, windFromDeg: null });
  assert.equal(sim.step({ cloudSeconds: 20, jstMinutes: 720, climate: 'spring', category: null, baseWeather, liveWeather: null }).isManual, false);

  // Zero NaN/Infinity on adversarial edge inputs
  const edgeSim = createAtmosphereSim(Number.NaN);
  const edgeSnap = edgeSim.step({
    cloudSeconds: Number.NaN,
    jstMinutes: Number.POSITIVE_INFINITY,
    climate: 'spring',
    category: null,
    baseWeather: { ...baseWeather, wind: [Number.NaN, Number.NEGATIVE_INFINITY] },
    liveWeather: {
      source: 'open-meteo',
      fetchedAt: '',
      observedAt: null,
      forecastIssuedAt: null,
      weatherCode: null,
      category: 'cloudy',
      cloudFraction: 0.5,
      snowIntensity: 0,
      tempC: Number.NaN,
      humidityPct: Number.POSITIVE_INFINITY,
      pressureHpa: Number.NaN,
      windMs: Number.NaN,
      windFromDeg: Number.NaN,
      precip1hMm: null,
      snowCm: null,
      summaryJa: '',
      summaryEn: '',
    },
  });
  assertSnapshotFinite(edgeSnap);
});

test('Open-Meteo pressure_msl and JMA AMeDAS normalPressure/pressure parse cleanly and bias liveCloudWeather within bounds', () => {
  const url = buildOpenMeteoUrl(35.0116, 135.7681);
  assert.match(url, /pressure_msl/);

  const om = parseOpenMeteoResponse({
    current: {
      time: '2026-12-31T12:00',
      temperature_2m: 14.5,
      relative_humidity_2m: 72,
      pressure_msl: 1004.2,
      precipitation: 0,
      snowfall: 0,
      weather_code: 2,
      cloud_cover: 50,
      wind_speed_10m: 3.4,
      wind_direction_10m: 250,
    },
  });
  assert.ok(om);
  assert.equal(om.pressureHpa, 1004.2);

  // Payload with only pressure_msl is non-empty, whereas empty `{ current: {} }` remains null
  assert.equal(parseOpenMeteoResponse({ current: {} }), null);
  const pressureOnly = parseOpenMeteoResponse({ current: { pressure_msl: 1018.5 } });
  assert.ok(pressureOnly);
  assert.equal(pressureOnly.pressureHpa, 1018.5);

  // JMA AMeDAS normalPressure preferred over station pressure; fallback to pressure when normalPressure qc != 0
  const obsNormal = parseJmaAmedasPoint({
    '20261231120000': {
      temp: [10.2, 0],
      humidity: [64, 0],
      normalPressure: [1016.8, 0],
      pressure: [1011.1, 0],
      wind: [2.8, 0],
      windDirection: [12, 0],
    },
  });
  assert.ok(obsNormal);
  assert.equal(obsNormal.pressureHpa, 1016.8);

  const obsFallback = parseJmaAmedasPoint({
    '20261231120000': {
      temp: [10.2, 0],
      normalPressure: [1016.8, 2], // bad QC
      pressure: [1009.4, 0],
    },
  });
  assert.ok(obsFallback);
  assert.equal(obsFallback.pressureHpa, 1009.4);

  const built = buildLiveKyotoWeather(null, obsNormal);
  assert.equal(built.pressureHpa, 1016.8);

  // liveCloudWeather biases base/top/cover gently for humid low pressure vs dry high pressure while respecting clamps
  const lowLive = { ...om, humidityPct: 92, pressureHpa: 994, windMs: 3.0, windFromDeg: 270 };
  const highLive = { ...om, humidityPct: 28, pressureHpa: 1032, windMs: 3.0, windFromDeg: 270 };
  const cwLow = liveCloudWeather(lowLive, 55, 'spring');
  const cwHigh = liveCloudWeather(highLive, 55, 'spring');
  assert.ok(cwLow.base >= LOWEST_CLOUD_BASE && cwLow.base <= 1800);
  assert.ok(cwHigh.base >= LOWEST_CLOUD_BASE && cwHigh.base <= 1800);
  assert.ok(cwLow.top >= cwLow.base + 450 && cwLow.top <= 8500);
  assert.ok(cwHigh.top >= cwHigh.base + 450 && cwHigh.top <= 8500);
  assert.ok(cwLow.cover >= 0.14 && cwLow.cover <= 0.64);
  assert.ok(cwHigh.cover >= 0.14 && cwHigh.cover <= 0.64);
  assert.ok(cwLow.base < cwHigh.base, 'humid low pressure lowers liveCloudWeather LCL base');
  assert.ok(cwLow.cover > cwHigh.cover, 'humid low pressure raises liveCloudWeather cover');
  assert.ok(cwLow.top - cwLow.base > cwHigh.top - cwHigh.base, 'humid low pressure deepens liveCloudWeather slab');
  assert.ok(Math.abs(cwLow.wind[0] - 3.0 * 0.00011) < 1e-12, 'liveCloudWeather wind uses metric WEATHER_SCALE');
});
