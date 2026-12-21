import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildOcclusion } from '../src/scripts/hero/building-occlusion.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import { AIRPORTS_CATALOG } from '../src/scripts/hero/airports-data.ts';
import {
  computeNearestAirportDistM,
  computeStereoPan,
  createAudioEnvContext,
  sampleBuiltDensity,
  updateAudioEnvContext,
} from '../src/scripts/hero/hero-audio-context.ts';

/** Fill a rectangular region `[x0, x1) × [z0, z1)` in a synthetic occlusion buffer. */
function fillRect(buf, width, height, stride, channel, box, x0, z0, x1, z1, value) {
  const [minX, minZ, maxX, maxZ] = box;
  for (let row = 0; row < height; row++) {
    const z = minZ + ((row + 0.5) / height) * (maxZ - minZ);
    if (z < z0 || z >= z1) continue;
    for (let col = 0; col < width; col++) {
      const x = minX + ((col + 0.5) / width) * (maxX - minX);
      if (x < x0 || x >= x1) continue;
      buf[(row * width + col) * stride + channel] = value;
    }
  }
}

/** Build a compact synthetic single-service or multi-service train fleet struct. */
function makeTrainFleet(services) {
  const routeIds = [];
  const routeIndex = new Map();
  const n = services.length;
  const svcRoute = new Int16Array(n);
  const svcX = new Float32Array(n);
  const svcY = new Float32Array(n);
  const svcZ = new Float32Array(n);
  const svcDx = new Float32Array(n);
  const svcDz = new Float32Array(n);
  const svcHalfSpan = new Float32Array(n);
  const svcSpeed = new Float32Array(n);
  const svcDir = new Int8Array(n);
  const svcVisible = new Uint8Array(n);
  const svcState = new Uint8Array(n);

  services.forEach((s, i) => {
    let r = routeIndex.get(s.routeId);
    if (r === undefined) {
      r = routeIds.length;
      routeIndex.set(s.routeId, r);
      routeIds.push(s.routeId);
    }
    svcRoute[i] = r;
    svcX[i] = s.x;
    svcY[i] = s.y ?? 0;
    svcZ[i] = s.z;
    svcDx[i] = s.dx ?? 1;
    svcDz[i] = s.dz ?? 0;
    svcHalfSpan[i] = s.halfSpan ?? 60;
    svcSpeed[i] = s.speed ?? 20;
    svcDir[i] = s.dir ?? 1;
    svcVisible[i] = s.visible ?? 1;
    svcState[i] = s.state ?? 0;
  });

  return {
    serviceCount: n,
    routeIds,
    svcRoute,
    svcX,
    svcY,
    svcZ,
    svcDx,
    svcDz,
    svcHalfSpan,
    svcSpeed,
    svcDir,
    svcVisible,
    svcState,
  };
}

test('computeStereoPan handles signs, [-0.88, 0.88] clamping, overhead softening, and non-finite guards', () => {
  // Camera right vector along +X (looking north -Z)
  const rightPan = computeStereoPan(60, 0, 0, 1, 0, 0);
  const leftPan = computeStereoPan(-60, 0, 0, 1, 0, 0);
  const aheadPan = computeStereoPan(0, 0, -60, 1, 0, 0);
  assert.ok(rightPan > 0.8 && rightPan <= 0.88);
  assert.ok(leftPan < -0.8 && leftPan >= -0.88);
  assert.equal(Math.abs(rightPan + leftPan) < 1e-12, true);
  assert.equal(aheadPan, 0);

  // Far lateral sources clamp cleanly to ±0.88
  assert.equal(computeStereoPan(10000, 0, 0, 1, 0, 0), 0.88);
  assert.equal(computeStereoPan(-10000, 0, 0, 1, 0, 0), -0.88);
  // Even with oversized right vector, output clamps to [-0.88, 0.88]
  assert.equal(computeStereoPan(50, 0, 0, 5, 0, 0), 0.88);
  assert.equal(computeStereoPan(-50, 0, 0, 5, 0, 0), -0.88);

  // Overhead / underfoot sources are centered and softened
  assert.equal(computeStereoPan(0, 120, 0, 1, 0, 0), 0);
  assert.equal(computeStereoPan(0, -80, 0, 1, 0, 0), 0);
  const slightlyOffOverhead = computeStereoPan(10, 120, 0, 1, 0, 0);
  const sameLateralAtGround = computeStereoPan(10, 0, 0, 1, 0, 0);
  assert.ok(slightlyOffOverhead > 0 && slightlyOffOverhead < 0.1);
  assert.ok(sameLateralAtGround > slightlyOffOverhead * 5);

  // Near-field softening prevents abrupt L/R jump right beside listener
  const veryCloseDefault = computeStereoPan(3, 0, 0, 1, 0, 0);
  const veryCloseHard = computeStereoPan(3, 0, 0, 1, 0, 0, 0);
  assert.ok(veryCloseDefault > 0 && veryCloseDefault < 0.3);
  assert.equal(veryCloseHard, 0.88);

  // Diagonal right vector works identically in 3D
  const invSqrt2 = Math.SQRT1_2;
  const diagPan = computeStereoPan(100, 0, 100, invSqrt2, 0, invSqrt2);
  assert.equal(diagPan, 0.88);

  // Non-finite and degenerate zero inputs safely return +0
  assert.equal(computeStereoPan(NaN, 0, 0, 1, 0, 0), 0);
  assert.equal(computeStereoPan(Infinity, 0, 0, 1, 0, 0), 0);
  assert.equal(computeStereoPan(10, 0, 0, NaN, 0, 0), 0);
  assert.equal(computeStereoPan(10, 0, 0, 1, 0, 0, NaN), 0);
  assert.equal(computeStereoPan(0, 0, 0, 1, 0, 0, 0), 0);
});

test('sampleBuiltDensity reads R-only and RG/RGBA textures with building-occlusion.ts UV orientation and -1 OOB fallback', () => {
  // 100×100 grid over [0, 0, 1000, 1000] (10 m/texel):
  // NW quadrant (x < 500, z < 500) = dense downtown (204 / 255 = 0.8)
  // NE quadrant (x >= 500, z < 500) = residential (76 / 255 ≈ 0.3)
  // SW quadrant (x < 500, z >= 500) = park (0)
  // SE quadrant (x >= 500, z >= 500) = mid density (128 / 255 ≈ 0.5)
  const coreBox = [0, 0, 1000, 1000];
  const rOnly = new Uint8Array(100 * 100);
  fillRect(rOnly, 100, 100, 1, 0, coreBox, 0, 0, 500, 500, 204);
  fillRect(rOnly, 100, 100, 1, 0, coreBox, 500, 0, 1000, 500, 76);
  fillRect(rOnly, 100, 100, 1, 0, coreBox, 0, 500, 500, 1000, 0);
  fillRect(rOnly, 100, 100, 1, 0, coreBox, 500, 500, 1000, 1000, 128);

  const srcR = { data: rOnly, width: 100, height: 100, stride: 1, coreBox };
  const downtown = sampleBuiltDensity(srcR, 250, 250, 95);
  const residential = sampleBuiltDensity(srcR, 750, 250, 95);
  const park = sampleBuiltDensity(srcR, 250, 750, 95);
  const seMid = sampleBuiltDensity(srcR, 750, 750, 95);

  assert.ok(Math.abs(downtown - 204 / 255) < 1e-6);
  assert.ok(Math.abs(residential - 76 / 255) < 1e-6);
  assert.equal(park, 0);
  assert.ok(Math.abs(seMid - 128 / 255) < 1e-6);
  assert.ok(downtown > seMid && seMid > residential && residential > park);

  // Out-of-bounds returns -1 even when within radiusM of the edge
  assert.equal(sampleBuiltDensity(srcR, -20, 250, 95), -1);
  assert.equal(sampleBuiltDensity(srcR, 1020, 250, 95), -1);
  assert.equal(sampleBuiltDensity(srcR, 250, -20, 95), -1);
  assert.equal(sampleBuiltDensity(srcR, 250, 1020, 95), -1);
  assert.equal(sampleBuiltDensity(null, 250, 250), -1);
  assert.equal(sampleBuiltDensity(undefined, 250, 250), -1);

  // RG texture (stride = 2): R=core, G=active south region [0, 1000, 1000, 2000]
  const regionBox = [0, 1000, 1000, 2000];
  const rgData = new Uint8Array(100 * 100 * 2);
  for (let i = 0; i < rOnly.length; i++) rgData[i * 2] = rOnly[i];
  fillRect(rgData, 100, 100, 2, 1, regionBox, 0, 1000, 1000, 2000, 153); // 0.6 in south region

  const srcRGActive = {
    data: rgData,
    width: 100,
    height: 100,
    stride: 2,
    coreBox,
    regionBox,
    regionActive: true,
  };
  assert.ok(Math.abs(sampleBuiltDensity(srcRGActive, 250, 250, 95) - 204 / 255) < 1e-6);
  assert.ok(Math.abs(sampleBuiltDensity(srcRGActive, 500, 1500, 95) - 153 / 255) < 1e-6);
  assert.equal(sampleBuiltDensity(srcRGActive, 500, 2100, 95), -1);

  // When regionActive is false, points in regionBox return -1 (caller falls back)
  const srcRGInactive = { ...srcRGActive, regionActive: false };
  assert.equal(sampleBuiltDensity(srcRGInactive, 500, 1500, 95), -1);
  assert.ok(Math.abs(sampleBuiltDensity(srcRGInactive, 250, 250, 95) - 204 / 255) < 1e-6);

  // RGBA texture (stride = 4) also reads R for core and G for active region
  const rgbaData = new Uint8Array(100 * 100 * 4);
  for (let i = 0; i < rOnly.length; i++) {
    rgbaData[i * 4] = rOnly[i];
    rgbaData[i * 4 + 1] = rgData[i * 2 + 1];
    rgbaData[i * 4 + 2] = 255;
    rgbaData[i * 4 + 3] = 255;
  }
  const srcRGBA = {
    data: rgbaData,
    width: 100,
    height: 100,
    stride: 4,
    coreBox,
    regionBox,
    regionActive: true,
  };
  assert.ok(Math.abs(sampleBuiltDensity(srcRGBA, 250, 250, 95) - 204 / 255) < 1e-6);
  assert.ok(Math.abs(sampleBuiltDensity(srcRGBA, 500, 1500, 95) - 153 / 255) < 1e-6);
});

test('sampleBuiltDensity UV mapping matches real buildOcclusion DataTexture (core + regional RG)', () => {
  const coreBox = [0, 0, 640, 640];
  const regionBox = [0, 640, 640, 1280];
  const coreTex = buildOcclusion(
    { boxes: [{ x: 120, z: 480, w: 60, d: 60, angle: 0, h: 12, ground: 0, kind: 0 }], polys: [] },
    coreBox,
    64,
  );
  const regionalTex = buildOcclusion(
    { boxes: [{ x: 460, z: 780, w: 60, d: 60, angle: 0, h: 12, ground: 0, kind: 0 }], polys: [] },
    regionBox,
    64,
    coreTex,
  );

  const builtSource = {
    data: regionalTex.image.data,
    width: 64,
    height: 64,
    stride: 2,
    coreBox,
    regionBox,
    regionActive: true,
  };

  // Building in core at (120, 480) reads 1.0 right on footprint; transposed/flipped coords read 0
  assert.equal(sampleBuiltDensity(builtSource, 120, 480, 10), 1);
  assert.equal(sampleBuiltDensity(builtSource, 120, 160, 10), 0); // would hit if V were flipped
  assert.equal(sampleBuiltDensity(builtSource, 480, 120, 10), 0); // would hit if row/col transposed

  // Building in active region at (460, 780) reads 1.0 on G channel; flipped V (1140) reads 0
  assert.equal(sampleBuiltDensity(builtSource, 460, 780, 10), 1);
  assert.equal(sampleBuiltDensity(builtSource, 460, 1140, 10), 0);
});

test('updateAudioEnvContext distinguishes downtown, urban park, forested mountain, water, and OOB fallback', () => {
  const coreBox = [0, 0, 2000, 2000];
  const data = new Uint8Array(200 * 200);
  // Whole core moderately built (120/255 ≈ 0.47), with a 300×300 m park clearing at [850..1150, 850..1150]
  data.fill(120);
  fillRect(data, 200, 200, 1, 0, coreBox, 850, 850, 1150, 1150, 0);
  const builtSource = { data, width: 200, height: 200, stride: 1, coreBox };

  const ctx = createAudioEnvContext();

  // 1. Dense downtown Kyoto basin floor (groundY = 45 m)
  updateAudioEnvContext(
    {
      camX: 400, camY: 65, camZ: 400,
      rx: 1, ry: 0, rz: 0,
      groundY: 45, aglM: 20,
      builtSource,
      sampleWoodland: () => 0,
      isWater: () => false,
    },
    ctx,
  );
  assert.equal(ctx.urbanFactor, 1);
  assert.ok(ctx.distantUrbanFactor > 0.4);
  assert.equal(ctx.forestFactor, 0);
  assert.equal(ctx.mountainFactor, 0);
  assert.equal(ctx.waterFactor, 0);
  assert.equal(ctx.ruralNatureFactor, 0);

  // 2. Urban park clearing (Imperial Palace): near built is 0, far built picks up surrounding city
  updateAudioEnvContext(
    {
      camX: 1000, camY: 60, camZ: 1000,
      rx: 1, ry: 0, rz: 0,
      groundY: 55, aglM: 5,
      builtSource,
      sampleWoodland: () => 0.35,
      isWater: () => false,
    },
    ctx,
  );
  assert.equal(ctx.urbanFactor, 0);
  assert.ok(ctx.distantUrbanFactor > 0.3, 'surrounding city should register as distantUrbanFactor');
  assert.ok(ctx.forestFactor > 0.4 && ctx.forestFactor < 0.6);
  assert.ok(ctx.ruralNatureFactor >= 0.65);

  // 3. Out-of-bounds high forested mountain (Mt. Hiei, groundY = 520 m)
  updateAudioEnvContext(
    {
      camX: 6000, camY: 540, camZ: -2000,
      rx: 1, ry: 0, rz: 0,
      groundY: 520, aglM: 20,
      builtSource,
      sampleWoodland: () => 0.9,
      isWater: () => false,
    },
    ctx,
  );
  assert.equal(ctx.urbanFactor, 0);
  assert.equal(ctx.distantUrbanFactor, 0);
  assert.equal(ctx.forestFactor, 1);
  assert.equal(ctx.mountainFactor, 1);
  assert.equal(ctx.ruralNatureFactor, 1);

  // 4. Out-of-bounds open river/lake (3 of 5 water taps hit, groundY = 60 m)
  updateAudioEnvContext(
    {
      camX: -1000, camY: 75, camZ: 500,
      rx: 1, ry: 0, rz: 0,
      groundY: 60, aglM: 15,
      builtSource,
      sampleWoodland: () => 0,
      isWater: (x) => x <= -1000, // hits center, west (-55), north, south -> 4/5 taps
    },
    ctx,
  );
  assert.ok(Math.abs(ctx.waterFactor - 0.8) < 1e-9);
  assert.ok(Math.abs(ctx.urbanFactor - (1 - 0.8 * 0.7)) < 1e-6);
  assert.ok(Math.abs(ctx.distantUrbanFactor - ctx.urbanFactor * 0.35) < 1e-6);
});

test('live train spatialization projects along 200 m Shinkansen consist, excludes tunnels, and signs Doppler correctly', () => {
  const ctx = createAudioEnvContext();
  // Camera at (0, 10, 0), facing north (-Z) so right vector is (+1, 0, 0).
  // Track runs east-west along z = 25, y = 12 (elevated viaduct: state = 1).
  // Shinkansen consist length = 200 m -> halfSpan = 100 m, speed = 38 m/s, moving +X (east).

  // 1. Approaching from the west: center at x = -180 -> nose is at x = -80!
  const approaching = makeTrainFleet([
    { routeId: 'jr-shinkansen', x: -180, y: 12, z: 25, dx: 1, dz: 0, halfSpan: 100, speed: 38, dir: 1, visible: 1, state: 1 },
  ]);
  updateAudioEnvContext(
    { camX: 0, camY: 10, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 5, trainFleet: approaching },
    ctx,
  );
  const expectedNoseDist = Math.hypot(-80, 2, 25);
  assert.ok(Math.abs(ctx.trainDistM - expectedNoseDist) < 1e-4, 'distance must project to consist nose, not center');
  assert.equal(ctx.trainKind, 'shinkansen');
  assert.equal(ctx.trainElevated, true);
  assert.equal(ctx.trainSpeedMps, 38);
  assert.ok(ctx.trainPresence > 0.85);
  assert.ok(ctx.trainPan < -0.7, 'approaching from west should pan left');
  assert.ok(ctx.trainRadialVel > 35, 'approaching train must have positive radial velocity');

  // 2. Passing directly abeam: center at x = -40 (camera at x = 0 lies along the 200 m body!)
  const passing = makeTrainFleet([
    { routeId: 'jr-shinkansen', x: -40, y: 12, z: 25, dx: 1, dz: 0, halfSpan: 100, speed: 38, dir: 1, visible: 1, state: 1 },
  ]);
  updateAudioEnvContext(
    { camX: 0, camY: 10, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 5, trainFleet: passing },
    ctx,
  );
  const expectedSideDist = Math.hypot(0, 2, 25);
  assert.ok(Math.abs(ctx.trainDistM - expectedSideDist) < 1e-4, 'closest point during pass-by stays beside listener');
  assert.equal(ctx.trainPan, 0);
  assert.equal(ctx.trainRadialVel, 0);

  // 3. Receding to the east: center at x = +180 -> tail is at x = +80!
  const receding = makeTrainFleet([
    { routeId: 'jr-shinkansen', x: 180, y: 12, z: 25, dx: 1, dz: 0, halfSpan: 100, speed: 38, dir: 1, visible: 1, state: 1 },
  ]);
  updateAudioEnvContext(
    { camX: 0, camY: 10, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 5, trainFleet: receding },
    ctx,
  );
  assert.ok(Math.abs(ctx.trainDistM - expectedNoseDist) < 1e-4);
  assert.ok(ctx.trainPan > 0.7, 'receding to east should pan right');
  assert.ok(ctx.trainRadialVel < -35, 'receding train must have negative radial velocity');

  // 4. Smooth nose-to-tail stereo pan sweep as a 200 m Shinkansen passes west -> east
  const sweepPans = [];
  for (const cx of [-160, -120, -100, 0, 100, 120, 160]) {
    const sweepFleet = makeTrainFleet([
      { routeId: 'jr-shinkansen', x: cx, y: 12, z: 25, dx: 1, dz: 0, halfSpan: 100, speed: 38, dir: 1, visible: 1, state: 1 },
    ]);
    updateAudioEnvContext(
      { camX: 0, camY: 10, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 5, trainFleet: sweepFleet },
      ctx,
    );
    sweepPans.push(ctx.trainPan);
  }
  assert.ok(sweepPans[0] < sweepPans[1] && sweepPans[1] < sweepPans[2]);
  assert.equal(sweepPans[2], 0);
  assert.equal(sweepPans[3], 0);
  assert.equal(sweepPans[4], 0);
  assert.ok(sweepPans[4] < sweepPans[5] && sweepPans[5] < sweepPans[6]);

  // 5. Westbound train (`dx = -1, dir = -1`, matching LiveTrainFleet signed heading) approaching from east
  const westboundApproach = makeTrainFleet([
    { routeId: 'jr-shinkansen', x: 180, y: 12, z: 25, dx: -1, dz: 0, halfSpan: 100, speed: 38, dir: -1, visible: 1, state: 1 },
  ]);
  updateAudioEnvContext(
    { camX: 0, camY: 10, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 5, trainFleet: westboundApproach },
    ctx,
  );
  assert.ok(ctx.trainPan > 0.7, 'eastbound-side train pans right');
  assert.ok(ctx.trainRadialVel > 35, 'westbound train approaching from east has positive radial velocity');

  // 5. Tunnel / underground trains (state >= 2) and invisible trains are silent even at 5 m
  const underground = makeTrainFleet([
    { routeId: 'hankyu-kyoto', x: 0, y: 5, z: 5, dx: 1, dz: 0, halfSpan: 80, speed: 22, dir: 1, visible: 1, state: 2 },
    { routeId: 'jr-sagano', x: 0, y: 5, z: 5, dx: 1, dz: 0, halfSpan: 60, speed: 22, dir: 1, visible: 0, state: 0 },
  ]);
  updateAudioEnvContext(
    { camX: 0, camY: 10, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 5, trainFleet: underground },
    ctx,
  );
  assert.equal(ctx.trainPresence, 0);
  assert.equal(ctx.trainDistM, Infinity);
  assert.equal(ctx.trainRadialVel, 0);

  // 6. Route ranges & classification: Randen (280 m) vs commuter (420 m) vs Shinkansen (520 m)
  const randenOutOfRange = makeTrainFleet([
    { routeId: 'randen-main', x: 0, y: 5, z: 300, dx: 1, dz: 0, halfSpan: 8, speed: 10, dir: 1, visible: 1, state: 0 },
  ]);
  updateAudioEnvContext(
    { camX: 0, camY: 5, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 0, trainFleet: randenOutOfRange },
    ctx,
  );
  assert.equal(ctx.trainPresence, 0, 'Randen at 300 m exceeds 280 m maxRange');

  const randenAndCommuter = makeTrainFleet([
    { routeId: 'randen-kitano', x: 0, y: 5, z: 120, dx: 1, dz: 0, halfSpan: 8, speed: 10, dir: 1, visible: 1, state: 0 },
    { routeId: 'hankyu-kyoto', x: 0, y: 5, z: 380, dx: 1, dz: 0, halfSpan: 60, speed: 22, dir: 1, visible: 1, state: 0 },
  ]);
  updateAudioEnvContext(
    { camX: 0, camY: 5, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 0, trainFleet: randenAndCommuter },
    ctx,
  );
  assert.equal(ctx.trainKind, 'randen', 'stronger nearby Randen should win over distant commuter');
  assert.equal(ctx.trainElevated, false);
  assert.ok(ctx.trainPresence > 0.4);

  // 7. Rider train override forces centered pan and tunnel resonance flag
  updateAudioEnvContext(
    {
      camX: 0, camY: 5, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 5, aglM: 0,
      trainFleet: underground,
      riderTrain: { routeId: 'jr-shinkansen', speedMps: 52, inTunnel: true },
    },
    ctx,
  );
  assert.equal(ctx.trainKind, 'shinkansen');
  assert.equal(ctx.trainPresence, 0.92);
  assert.equal(ctx.trainPan, 0);
  assert.equal(ctx.trainElevated, true);
  assert.equal(ctx.trainSpeedMps, 52);
  assert.equal(ctx.trainDistM, 0);
  assert.equal(ctx.trainRadialVel, 0);
});

test('traffic probe integration scales with distance/speed and attenuates to zero at aglM >= 135', () => {
  const ctx = createAudioEnvContext();
  const busProbe = {
    flowDensity: 0.72,
    hasNearest: true,
    carX: 30,
    carY: 10,
    carZ: 0,
    carVx: 0,
    carVz: 14,
    carSpeed: 14,
    carIsBus: true,
  };

  // Low altitude near bus: strong pass-by panned right
  updateAudioEnvContext(
    { camX: 0, camY: 20, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 10, aglM: 10, trafficProbe: busProbe },
    ctx,
  );
  assert.ok(Math.abs(ctx.roadProximity - 0.72) < 1e-9);
  assert.ok(ctx.carPassStrength > 0.9);
  assert.ok(ctx.carPassPan > 0.7);
  assert.equal(ctx.carPassSpeed, 14);
  assert.equal(ctx.carIsBus, true);
  const lowStrength = ctx.carPassStrength;

  // Mid altitude (aglM = 90) attenuates pass-by strength
  updateAudioEnvContext(
    { camX: 0, camY: 100, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 10, aglM: 90, trafficProbe: busProbe },
    ctx,
  );
  assert.ok(ctx.carPassStrength > 0 && ctx.carPassStrength < lowStrength * 0.5);

  // High altitude (aglM = 135 and above) silences individual car pass-by completely
  updateAudioEnvContext(
    { camX: 0, camY: 145, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 10, aglM: 135, trafficProbe: busProbe },
    ctx,
  );
  assert.equal(ctx.carPassStrength, 0);
  assert.equal(ctx.carPassPan, 0);
  assert.equal(ctx.carPassSpeed, 0);
  assert.equal(ctx.carIsBus, false);
  assert.ok(Math.abs(ctx.roadProximity - 0.72) < 1e-9);

  // High altitude (aglM = 250) stays zero
  updateAudioEnvContext(
    { camX: 0, camY: 260, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 10, aglM: 250, trafficProbe: busProbe },
    ctx,
  );
  assert.equal(ctx.carPassStrength, 0);
});

test('zero-allocation reuse of AudioEnvContext mutates in-place and resets all optional fields cleanly', () => {
  const ctx = createAudioEnvContext();
  const fleet = makeTrainFleet([
    { routeId: 'jr-shinkansen', x: 40, y: 12, z: 20, dx: 1, dz: 0, halfSpan: 100, speed: 38, dir: 1, visible: 1, state: 1 },
  ]);

  // Populate every single field in frame 1
  const ret1 = updateAudioEnvContext(
    {
      camX: 0, camY: 15, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 10, aglM: 5,
      sampleWoodland: () => 0.8,
      isWater: () => true,
      trafficProbe: {
        flowDensity: 0.9, hasNearest: true,
        carX: -20, carY: 10, carZ: 0, carVx: 10, carVz: 0, carSpeed: 10, carIsBus: true,
      },
      trainFleet: fleet,
      crossingResult: {
        active: true, intensity: 0.85, distM: 42, pan: -0.45, crossingId: 17, isTram: true,
      },
    },
    ctx,
  );
  assert.strictEqual(ret1, ctx);
  assert.equal(ctx.crossingActive, true);
  assert.equal(ctx.crossingIntensity, 0.85);
  assert.equal(ctx.crossingDistM, 42);
  assert.equal(ctx.crossingPan, -0.45);
  assert.equal(ctx.crossingId, 17);
  assert.equal(ctx.crossingIsTram, true);
  assert.ok(ctx.trainPresence > 0);
  assert.ok(ctx.carPassStrength > 0);

  // Frame 2 with all optional sources null must cleanly zero/reset every transient field on same object
  const ret2 = updateAudioEnvContext(
    {
      camX: 0, camY: 300, camZ: 0, rx: 1, ry: 0, rz: 0, groundY: 280, aglM: 20,
      builtSource: null,
      sampleWoodland: null,
      isWater: null,
      trafficProbe: null,
      trainFleet: null,
      crossingResult: null,
      riderTrain: null,
    },
    ctx,
  );
  assert.strictEqual(ret2, ctx);
  assert.equal(ctx.forestFactor, 0);
  assert.equal(ctx.waterFactor, 0);
  assert.equal(ctx.roadProximity, 0);
  assert.equal(ctx.carPassStrength, 0);
  assert.equal(ctx.carPassPan, 0);
  assert.equal(ctx.carPassSpeed, 0);
  assert.equal(ctx.carIsBus, false);
  assert.equal(ctx.trainPresence, 0);
  assert.equal(ctx.trainDistM, Infinity);
  assert.equal(ctx.trainSpeedMps, 0);
  assert.equal(ctx.trainPan, 0);
  assert.equal(ctx.trainKind, 'commuter');
  assert.equal(ctx.trainElevated, false);
  assert.equal(ctx.trainRadialVel, 0);
  assert.equal(ctx.crossingActive, false);
  assert.equal(ctx.crossingIntensity, 0);
  assert.equal(ctx.crossingDistM, 0);
  assert.equal(ctx.crossingPan, 0);
  assert.equal(ctx.crossingId, 0);
  assert.equal(ctx.crossingIsTram, false);
  assert.equal(ctx.oceanFactor, 0);
  assert.equal(ctx.coastSurfFactor, 0);
  assert.equal(ctx.lakeFactor, 0);
  assert.equal(ctx.alpineWindFactor, 0);
  assert.equal(ctx.airportFactor, 0);
  assert.equal(ctx.latDeg, 35.01);

  // Repeated hot-loop invocations preserve exact struct identity and key shape
  const expectedKeys = Object.keys(ctx);
  const src = {
    camX: 10, camY: 20, camZ: 10, rx: 1, ry: 0, rz: 0, groundY: 15, aglM: 5,
    trainFleet: fleet,
  };
  for (let i = 0; i < 2000; i++) {
    src.camX = (i % 400) - 200;
    assert.strictEqual(updateAudioEnvContext(src, ctx), ctx);
  }
  assert.deepEqual(Object.keys(ctx), expectedKeys);
});

test('paused rail ride and stationary trains stay silent (trainPresence === 0)', () => {
  const ctx = createAudioEnvContext();
  const parkedFleet = {
    routeCount: 1,
    serviceCount: 1,
    routeIds: ['jr-kyoto'],
    routeServiceStart: new Int32Array([0]),
    routeServiceCount: new Int32Array([1]),
    svcRoute: new Int16Array([0]),
    svcX: new Float32Array([0]),
    svcY: new Float32Array([10]),
    svcZ: new Float32Array([0]),
    svcDx: new Float32Array([1]),
    svcDz: new Float32Array([0]),
    svcHalfSpan: new Float32Array([40]),
    svcSpeed: new Float32Array([0]),
    svcDir: new Int8Array([1]),
    svcVisible: new Uint8Array([1]),
    svcState: new Uint8Array([0]),
  };
  updateAudioEnvContext(
    {
      camX: 0, camY: 15, camZ: 20, rx: 1, ry: 0, rz: 0, groundY: 10, aglM: 5,
      trainFleet: parkedFleet,
      riderTrain: { routeId: 'jr-kyoto', speedMps: 0, inTunnel: false },
    },
    ctx,
  );
  assert.equal(ctx.trainPresence, 0, 'paused rider and parked train must produce zero train presence');
});

test('hero-audio-context stays pure TypeScript with zero Three.js runtime imports', () => {
  const source = readFileSync(new URL('../src/scripts/hero/hero-audio-context.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from\s+['"]three['"]/);
  assert.doesNotMatch(source, /import\s+['"]three['"]/);
});

test('nationwide Tokyo CBD, Okinawa beach, Mt. Fuji summit, Hokkaido winter field, and inland lakes compute accurate environmental factors', () => {
  const ctx = createAudioEnvContext();

  // 1. Tokyo CBD (Shibuya/Marunouchi): dense nationwide urban density -> urbanFactor > 0.6, minimal forest, no surf/alpine
  const tokyo = toLocal(35.6812, 139.7671);
  updateAudioEnvContext(
    {
      camX: tokyo.x, camY: 42, camZ: tokyo.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 12, aglM: 30,
      inKansai: false,
      nationwideUrbanDensity: () => 0.86,
      waterSample: () => 0,
    },
    ctx,
  );
  assert.ok(ctx.urbanFactor > 0.6, `expected Tokyo CBD urbanFactor > 0.6, got ${ctx.urbanFactor}`);
  assert.ok(ctx.distantUrbanFactor > 0.3);
  assert.ok(ctx.forestFactor < 0.1);
  assert.equal(ctx.oceanFactor, 0);
  assert.equal(ctx.coastSurfFactor, 0);
  assert.equal(ctx.alpineWindFactor, 0);
  assert.ok(Math.abs(ctx.latDeg - 35.68) < 0.05, 'latDeg auto-derives cleanly from camZ outside Kansai');

  // 2. Okinawa sandy beach: low-elevation coastline -> urbanFactor < 0.1, coastSurfFactor > 0.4, latDeg ~ 26.2°N
  const okinawa = toLocal(26.2124, 127.6792);
  updateAudioEnvContext(
    {
      camX: okinawa.x, camY: 12, camZ: okinawa.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 2, aglM: 10,
      inKansai: false,
      latDeg: 26.21,
      nationwideUrbanDensity: () => 0.02,
      // Straight N-S shoreline: ocean (1.0) just west of beach, land (0.0) on beach & east
      waterSample: (wx) => (wx < okinawa.x - 10 ? 1.0 : 0.0),
    },
    ctx,
  );
  assert.ok(ctx.urbanFactor < 0.1, `expected Okinawa beach urbanFactor < 0.1, got ${ctx.urbanFactor}`);
  assert.ok(ctx.coastSurfFactor > 0.4, `expected Okinawa beach coastSurfFactor > 0.4, got ${ctx.coastSurfFactor}`);
  assert.equal(ctx.lakeFactor, 0);
  assert.equal(ctx.alpineWindFactor, 0);
  assert.ok(Math.abs(ctx.latDeg - 26.21) < 1e-6);

  // 3. High coastal cliff (> 32 m) suppresses beach surf cleanly
  updateAudioEnvContext(
    {
      camX: okinawa.x, camY: 55, camZ: okinawa.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 45, aglM: 10,
      inKansai: false,
      latDeg: 26.21,
      nationwideUrbanDensity: () => 0,
      waterSample: (wx) => (wx < okinawa.x - 10 ? 1.0 : 0.0),
    },
    ctx,
  );
  assert.equal(ctx.coastSurfFactor, 0, 'high cliff above 32 m should have zero beach surf');

  // 4. Mt. Fuji summit (3,776 m): barren volcanic rock/snow -> forestFactor === 0, alpineWindFactor > 0.8
  const fuji = toLocal(35.3606, 138.7274);
  updateAudioEnvContext(
    {
      camX: fuji.x, camY: 3820, camZ: fuji.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 3776, aglM: 44,
      inKansai: false,
      latDeg: 35.36,
      nationwideUrbanDensity: () => 0,
      waterSample: () => 0,
    },
    ctx,
  );
  assert.equal(ctx.urbanFactor, 0);
  assert.equal(ctx.forestFactor, 0, 'Mt. Fuji summit above 2,350 m treeline must have forestFactor === 0');
  assert.ok(ctx.alpineWindFactor > 0.8, `expected Mt. Fuji alpineWindFactor > 0.8, got ${ctx.alpineWindFactor}`);
  assert.equal(ctx.mountainFactor, 1);

  // 5. Mt. Fuji forested foothills (900 m): lush forest, zero alpine wind
  updateAudioEnvContext(
    {
      camX: fuji.x + 9000, camY: 930, camZ: fuji.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 900, aglM: 30,
      inKansai: false,
      nationwideUrbanDensity: () => 0,
      waterSample: () => 0,
    },
    ctx,
  );
  assert.ok(ctx.forestFactor > 0.9, 'forested foothills below treeline should have strong forestFactor');
  assert.equal(ctx.alpineWindFactor, 0);

  // 6. Inland alpine lake (Lake Kawaguchi, groundY = 830 m, waterSample = 0.5)
  updateAudioEnvContext(
    {
      camX: fuji.x, camY: 850, camZ: fuji.z - 14000,
      rx: 1, ry: 0, rz: 0,
      groundY: 830, aglM: 20,
      inKansai: false,
      nationwideUrbanDensity: () => 0,
      waterSample: () => 0.5,
    },
    ctx,
  );
  assert.equal(ctx.lakeFactor, 1);
  assert.equal(ctx.waterFactor, 1);
  assert.equal(ctx.oceanFactor, 0);
  assert.equal(ctx.coastSurfFactor, 0);
  assert.equal(ctx.forestFactor, 0);

  // 7. Hokkaido winter rural field (no nationwideUrbanDensity passed -> NEVER invents urbanFactor = 1)
  const hokkaido = toLocal(43.25, 142.35);
  updateAudioEnvContext(
    {
      camX: hokkaido.x, camY: 60, camZ: hokkaido.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 35, aglM: 25,
      inKansai: false,
      waterSample: () => 0,
    },
    ctx,
  );
  assert.equal(ctx.urbanFactor, 0, 'nationwide rural plains must never fall back to fake urbanFactor = 1');
  assert.ok(ctx.latDeg > 42.5);
  assert.ok(ctx.forestFactor > 0.2 && ctx.forestFactor < 0.6);
});

test('Kansai Osaka Bay and Lake Biwa heuristics produce ocean/surf and lake factors cleanly', () => {
  const ctx = createAudioEnvContext();

  // Osaka Bay water inside Kansai (wx < -22000, wz > 28000, sea level)
  updateAudioEnvContext(
    {
      camX: -30000, camY: 20, camZ: 35000,
      rx: 1, ry: 0, rz: 0,
      groundY: 0.5, aglM: 19.5,
      inKansai: true,
    },
    ctx,
  );
  assert.ok(ctx.oceanFactor > 0.9, 'Osaka Bay must register oceanFactor');
  assert.ok(ctx.waterFactor > 0.9);
  assert.equal(ctx.lakeFactor, 0);
  assert.ok(ctx.coastSurfFactor > 0.3, 'near-shore Osaka Bay gets gentle bay surf');

  // Lake Biwa inside Kansai (wx > 14000, wz < 12000, groundY ~ 85 m)
  updateAudioEnvContext(
    {
      camX: 20000, camY: 110, camZ: -6000,
      rx: 1, ry: 0, rz: 0,
      groundY: 85, aglM: 25,
      inKansai: true,
    },
    ctx,
  );
  assert.ok(ctx.lakeFactor > 0.9, 'Lake Biwa must register lakeFactor');
  assert.ok(ctx.waterFactor > 0.9);
  assert.equal(ctx.oceanFactor, 0);
  assert.equal(ctx.coastSurfFactor, 0);
});

test('airportFactor detects all 11 major Japanese airports within 2,500 m and attenuates smoothly above 450 m AGL', () => {
  const ctx = createAudioEnvContext();
  const haneda = AIRPORTS_CATALOG.find((a) => a.id === 'haneda');
  assert.ok(haneda);
  const hPos = toLocal(haneda.lat, haneda.lon);

  assert.ok(computeNearestAirportDistM(hPos.x, hPos.z) < 1, 'Haneda center distance should be ~0 m');

  // Low over Haneda terminal/apron -> airportFactor > 0.5 (=== 1)
  updateAudioEnvContext(
    {
      camX: hPos.x, camY: 35, camZ: hPos.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 5, aglM: 30,
      inKansai: false,
      nationwideUrbanDensity: () => 0.3,
    },
    ctx,
  );
  assert.ok(ctx.airportFactor > 0.5, `expected Haneda airportFactor > 0.5, got ${ctx.airportFactor}`);
  assert.equal(ctx.airportFactor, 1);

  // At ~1,000 m from Haneda center (runway threshold) -> still > 0.5
  updateAudioEnvContext(
    {
      camX: hPos.x + 1000, camY: 45, camZ: hPos.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 5, aglM: 40,
      inKansai: false,
    },
    ctx,
  );
  assert.ok(ctx.airportFactor > 0.5, `expected runway airportFactor > 0.5, got ${ctx.airportFactor}`);

  // High altitude over Haneda (aglM = 950 -> ~half, aglM = 1500 -> 0)
  updateAudioEnvContext(
    {
      camX: hPos.x, camY: 955, camZ: hPos.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 5, aglM: 950,
      inKansai: false,
    },
    ctx,
  );
  assert.ok(ctx.airportFactor > 0.3 && ctx.airportFactor < 0.7);

  updateAudioEnvContext(
    {
      camX: hPos.x, camY: 1505, camZ: hPos.z,
      rx: 1, ry: 0, rz: 0,
      groundY: 5, aglM: 1500,
      inKansai: false,
    },
    ctx,
  );
  assert.equal(ctx.airportFactor, 0, 'high cruise above 1,450 m AGL silences airport apron factor');

  // Verify every one of the 11 catalog airports registers airportFactor === 1 at low AGL
  for (const ap of AIRPORTS_CATALOG) {
    const p = toLocal(ap.lat, ap.lon);
    updateAudioEnvContext(
      {
        camX: p.x, camY: 40, camZ: p.z,
        rx: 1, ry: 0, rz: 0,
        groundY: 10, aglM: 30,
        inKansai: false,
      },
      ctx,
    );
    assert.equal(ctx.airportFactor, 1, `expected airportFactor === 1 at ${ap.id}`);
  }

  // Explicit nearestAirportDistM override works cleanly
  updateAudioEnvContext(
    {
      camX: 0, camY: 40, camZ: 0,
      rx: 1, ry: 0, rz: 0,
      groundY: 10, aglM: 30,
      nearestAirportDistM: 600,
    },
    ctx,
  );
  assert.ok(ctx.airportFactor > 0.9);
  updateAudioEnvContext(
    {
      camX: 0, camY: 40, camZ: 0,
      rx: 1, ry: 0, rz: 0,
      groundY: 10, aglM: 30,
      nearestAirportDistM: 3000,
    },
    ctx,
  );
  assert.equal(ctx.airportFactor, 0);
});

