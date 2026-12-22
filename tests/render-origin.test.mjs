import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import {
  ORIGIN,
  M_PER_DEG_LON,
  M_PER_DEG_LAT,
  toLocal,
} from '../src/scripts/hero/geo.ts';
import {
  KANSAI_CORE_BOX,
  JAPAN_BOUNDS,
  RENDER_ORIGIN_SNAP_M,
  KANSAI_BLEND_BAND_M,
  createRenderOrigin,
  tileMetresPerDegree,
  distOutsideBox,
  inKansaiCore,
  updateRenderOrigin,
  worldToRenderX,
  worldToRenderZ,
  renderToWorldX,
  renderToWorldZ,
} from '../src/scripts/hero/render-origin.ts';
import {
  EXPLORE_CEILING,
  clampExplorerPosition,
  moveExplorer,
  zoomExplorerTowardRay,
} from '../src/scripts/hero/free-explore.ts';
import {
  DEFAULT_SPACEMOUSE_SETTINGS,
  WORLD_BOUNDS,
  decomposeCameraAffine,
  stepSpaceMouseCamera,
} from '../src/scripts/hero/spacemouse-camera.ts';
import {
  BIRD_CEILING,
  BIRD_MIN_CLEARANCE,
  createInitialBirdState,
  stepBirdFlight,
} from '../src/scripts/hero/bird-flight.ts';
import { decodeViewHash, encodeViewHash } from '../src/scripts/hero/view-share.ts';

function loadSkyModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export { RADIUS, SKY_RADIUS, buildCelestial, buildSkyDome } from './src/scripts/hero/sky.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', compiled)(
    (id) => (id === 'three' ? THREE : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports;
}

const { createEnv, RADIUS, SKY_RADIUS, buildCelestial } = loadSkyModules();

test('Kansai core is a strict no-op with identity render-origin transform', () => {
  const state = createRenderOrigin();
  assert.deepEqual(state, {
    ox: 0,
    oz: 0,
    lat0: ORIGIN.lat,
    sx: 1,
    sy: 1,
    distOutsideKansai: 0,
    inKansai: true,
  });

  const kansaiPoints = [
    [0, 0], // Kyoto Shijo-Karasuma
    [-3755, -700], // KUAS Uzumasa
    [-25000, 35000], // Osaka
    [70000, 135000], // SE corner of KANSAI_CORE_BOX
    [-145000, -95000], // NW corner of KANSAI_CORE_BOX
  ];
  for (const [wx, wz] of kansaiPoints) {
    assert.equal(inKansaiCore(wx, wz), true);
    assert.equal(distOutsideBox(wx, wz, KANSAI_CORE_BOX), 0);
    assert.equal(updateRenderOrigin(state, wx, wz), false);
    assert.equal(state.ox, 0);
    assert.equal(state.oz, 0);
    assert.equal(state.sx, 1);
    assert.equal(state.sy, 1);
    assert.equal(state.lat0, ORIGIN.lat);
    assert.equal(state.inKansai, true);
    assert.equal(state.distOutsideKansai, 0);
    assert.equal(worldToRenderX(state, wx), wx);
    assert.equal(worldToRenderZ(state, wz), wz);
  }
});

test('distOutsideBox computes exact Euclidean distance outside KANSAI_CORE_BOX', () => {
  assert.equal(distOutsideBox(0, 0, KANSAI_CORE_BOX), 0);
  assert.equal(distOutsideBox(75000, 0, KANSAI_CORE_BOX), 5000);
  assert.equal(distOutsideBox(-150000, 0, KANSAI_CORE_BOX), 5000);
  assert.equal(distOutsideBox(0, -105000, KANSAI_CORE_BOX), 10000);
  assert.equal(distOutsideBox(0, 145000, KANSAI_CORE_BOX), 10000);
  // 3-4-5 diagonal past NE corner (70000, -95000)
  assert.equal(distOutsideBox(73000, -99000, KANSAI_CORE_BOX), 5000);
  assert.equal(inKansaiCore(70001, 0), false);
});

test('smoothscale blends monotonically across Kansai rim and locks cleanly outside blend band', () => {
  const north = createRenderOrigin();
  const northDists = [0, 5000, 15000, 25000, KANSAI_BLEND_BAND_M, 80000];
  let prevSx = 1;
  for (const d of northDists) {
    const wz = KANSAI_CORE_BOX[1] - d;
    updateRenderOrigin(north, 0, wz);
    if (d === 0) {
      assert.equal(north.sx, 1);
      assert.equal(north.inKansai, true);
    } else {
      assert.equal(north.inKansai, false);
      assert.equal(north.distOutsideKansai, d);
      // Moving north reduces metres-per-degree longitude monotonically -> sx < 1
      assert.ok(north.sx < prevSx, `expected sx to decrease northward at d=${d}: ${north.sx} vs ${prevSx}`);
      prevSx = north.sx;
    }
  }

  // Moving south increases metres-per-degree longitude monotonically -> sx > 1
  const south = createRenderOrigin();
  const wzMid = KANSAI_CORE_BOX[3] + KANSAI_BLEND_BAND_M * 0.5;
  const wzFar = KANSAI_CORE_BOX[3] + KANSAI_BLEND_BAND_M * 2;
  updateRenderOrigin(south, 0, wzMid);
  const sxMid = south.sx;
  updateRenderOrigin(south, 0, wzFar);
  const sxFar = south.sx;
  assert.ok(sxMid > 1 && sxFar > sxMid, `expected southward sx > 1: mid=${sxMid}, far=${sxFar}`);
});

test('floating origin snaps to 16,384 m power-of-two grid, avoids border thrashing, and resets inside Kansai', () => {
  assert.equal(RENDER_ORIGIN_SNAP_M, 16384);
  assert.equal(RENDER_ORIGIN_SNAP_M & (RENDER_ORIGIN_SNAP_M - 1), 0, 'snap grid is power-of-two');

  const state = createRenderOrigin();
  // Crossing just past the Kansai edge (< 16384 m) keeps ox=0, oz=0 (hysteresis prevents border thrashing)
  assert.equal(updateRenderOrigin(state, KANSAI_CORE_BOX[2] + 5000, 0), false);
  assert.equal(state.ox, 0);
  assert.equal(state.oz, 0);

  // Moving beyond RENDER_ORIGIN_SNAP_M outside Kansai rebases to exact 16,384 m multiple
  const tokyo = toLocal(35.6812, 139.7671);
  assert.equal(updateRenderOrigin(state, tokyo.x, tokyo.z), true);
  assert.equal(Number.isInteger(state.ox / RENDER_ORIGIN_SNAP_M), true);
  assert.equal(Number.isInteger(state.oz / RENDER_ORIGIN_SNAP_M), true);
  assert.ok(Math.hypot(tokyo.x - state.ox, tokyo.z - state.oz) <= RENDER_ORIGIN_SNAP_M);

  // Small move near Tokyo does not rebase
  const savedOx = state.ox;
  const savedOz = state.oz;
  assert.equal(updateRenderOrigin(state, tokyo.x + 2500, tokyo.z - 1800), false);
  assert.equal(state.ox, savedOx);
  assert.equal(state.oz, savedOz);

  // Moving > 16,384 m away from current render origin triggers a new snapped rebase
  assert.equal(updateRenderOrigin(state, savedOx + RENDER_ORIGIN_SNAP_M + 500, savedOz), true);
  assert.equal(Number.isInteger(state.ox / RENDER_ORIGIN_SNAP_M), true);
  assert.equal(Number.isInteger(state.oz / RENDER_ORIGIN_SNAP_M), true);
  assert.notEqual(state.ox, savedOx);

  // Returning to Kansai snaps back to (0, 0) and reports rebased=true once, then false
  assert.equal(updateRenderOrigin(state, 0, 0), true);
  assert.equal(state.ox, 0);
  assert.equal(state.oz, 0);
  assert.equal(state.sx, 1);
  assert.equal(state.sy, 1);
  assert.equal(state.inKansai, true);
  assert.equal(updateRenderOrigin(state, 0, 0), false);
});

test('worldToRender and renderToWorld round-trip accurately across all of Japan', () => {
  const cities = [
    { name: 'Kyoto', lat: 35.0036, lon: 135.7595 },
    { name: 'Tokyo', lat: 35.6812, lon: 139.7671 },
    { name: 'Mt. Fuji', lat: 35.3606, lon: 138.7274 },
    { name: 'Sapporo', lat: 43.0618, lon: 141.3545 },
    { name: 'Cape Soya', lat: 45.5228, lon: 141.9366 },
    { name: 'Naha', lat: 26.2124, lon: 127.6809 },
    { name: 'Yonaguni', lat: 24.4558, lon: 122.9336 },
  ];

  const state = createRenderOrigin();
  for (const city of cities) {
    const p = toLocal(city.lat, city.lon);
    // Verify all Japanese extremes sit inside JAPAN_BOUNDS
    assert.ok(
      p.x >= JAPAN_BOUNDS[0] && p.x <= JAPAN_BOUNDS[2] && p.z >= JAPAN_BOUNDS[1] && p.z <= JAPAN_BOUNDS[3],
      `${city.name} (${p.x.toFixed(0)}, ${p.z.toFixed(0)}) must fit inside JAPAN_BOUNDS`,
    );
    updateRenderOrigin(state, p.x, p.z);
    // Test points around the camera up to 50 km away
    for (const [dx, dz] of [[0, 0], [12345.67, -8765.43], [-42000.25, 31500.75]]) {
      const wx = p.x + dx;
      const wz = p.z + dz;
      const rx = worldToRenderX(state, wx);
      const rz = worldToRenderZ(state, wz);
      const backX = renderToWorldX(state, rx);
      const backZ = renderToWorldZ(state, rz);
      assert.ok(Math.abs(backX - wx) < 1e-8, `${city.name} X round-trip err=${Math.abs(backX - wx)}`);
      assert.ok(Math.abs(backZ - wz) < 1e-8, `${city.name} Z round-trip err=${Math.abs(backZ - wz)}`);
    }
    // Render camera stays close to render origin outside Kansai (eliminates GPU float32 jitter)
    if (!state.inKansai) {
      const camRx = worldToRenderX(state, p.x);
      const camRz = worldToRenderZ(state, p.z);
      assert.ok(
        Math.hypot(camRx, camRz) <= RENDER_ORIGIN_SNAP_M * 1.25,
        `${city.name} render-space camera too far from origin: (${camRx.toFixed(0)}, ${camRz.toFixed(0)})`,
      );
    }
  }
});

test('WGS84 tileMetresPerDegree matches geo.ts at Kyoto and accurate ellipsoid radii across Japan', () => {
  const [kyotoLon, kyotoLat] = tileMetresPerDegree(ORIGIN.lat);
  assert.ok(Math.abs(kyotoLon - M_PER_DEG_LON) < 1e-6, `Kyoto mLon=${kyotoLon} vs ${M_PER_DEG_LON}`);
  assert.ok(Math.abs(kyotoLat - M_PER_DEG_LAT) < 1e-6, `Kyoto mLat=${kyotoLat} vs ${M_PER_DEG_LAT}`);

  // Reference WGS84 values:
  // Cape Soya (45.55°N): mLon ≈ 78089 m, mLat ≈ 111143 m
  // Sapporo   (43.06°N): mLon ≈ 81475 m, mLat ≈ 111095 m
  // Tokyo     (35.68°N): mLon ≈ 90531 m, mLat ≈ 110953 m
  // Naha      (26.21°N): mLon ≈ 99939 m, mLat ≈ 110790 m
  const samples = [
    { name: 'Cape Soya', lat: 45.55, expectedLon: 78089, expectedLat: 111143 },
    { name: 'Sapporo', lat: 43.06, expectedLon: 81475, expectedLat: 111095 },
    { name: 'Tokyo', lat: 35.68, expectedLon: 90531, expectedLat: 110953 },
    { name: 'Kyoto', lat: 35.0036, expectedLon: 91284.17, expectedLat: 110940.64 },
    { name: 'Naha', lat: 26.21, expectedLon: 99939, expectedLat: 110790 },
  ];

  for (const s of samples) {
    const [mLon, mLat] = tileMetresPerDegree(s.lat);
    assert.ok(
      Math.abs(mLon - s.expectedLon) < 25,
      `${s.name} mLon=${mLon.toFixed(2)} expected ~${s.expectedLon}`,
    );
    assert.ok(
      Math.abs(mLat - s.expectedLat) < 10,
      `${s.name} mLat=${mLat.toFixed(2)} expected ~${s.expectedLat}`,
    );
  }
});

test('altitude ceilings support Mt. Fuji (3,776 m) and never invert clamp bounds across free-explore, spacemouse, and bird flight', () => {
  assert.ok(EXPLORE_CEILING >= 12000, `EXPLORE_CEILING=${EXPLORE_CEILING}`);
  assert.ok(WORLD_BOUNDS.maxY >= 12000, `WORLD_BOUNDS.maxY=${WORLD_BOUNDS.maxY}`);
  assert.ok(BIRD_CEILING >= 5200, `BIRD_CEILING=${BIRD_CEILING}`);

  const fujiGround = () => 3776;
  const fuji = toLocal(35.3606, 138.7274);

  // free-explore: above Mt. Fuji summit and up to 12,000 m ceiling
  const ep = { x: fuji.x, y: 3700, z: fuji.z };
  clampExplorerPosition(ep, fujiGround, JAPAN_BOUNDS);
  assert.equal(ep.y, 3776 + 25);

  ep.y = 11990;
  moveExplorer(ep, 0, 0, 0, 1, 0.1, true, fujiGround, JAPAN_BOUNDS);
  assert.equal(ep.y, EXPLORE_CEILING);

  const zoomAtTop = { x: fuji.x, y: EXPLORE_CEILING, z: fuji.z };
  zoomExplorerTowardRay(zoomAtTop, { x: 0, y: -0.5, z: -0.866 }, 0.7, fujiGround, JAPAN_BOUNDS);
  assert.equal(zoomAtTop.y, EXPLORE_CEILING);

  // free-explore non-inversion guard on synthetic ultra-high ground (> 12,000 m)
  const extremeGround = () => 13000;
  const ext = { x: 0, y: 12500, z: 0 };
  clampExplorerPosition(ext, extremeGround, JAPAN_BOUNDS);
  assert.equal(ext.y, 13025, 'lo <= hi even above EXPLORE_CEILING');
  ext.y = 20000;
  clampExplorerPosition(ext, extremeGround, JAPAN_BOUNDS);
  assert.equal(ext.y, 17000, 'maxAlt lifts to groundY + 4000');

  // spacemouse-camera: Mt. Fuji and extreme terrain non-inversion
  const smFuji = { x: fuji.x, y: 3700, z: fuji.z, yaw: 0, pitch: -20, roll: 0 };
  stepSpaceMouseCamera(
    smFuji,
    { right: 0, forward: 0, up: 0, tiltUp: 0, rollRight: 0, twistRight: 0 },
    0.05,
    DEFAULT_SPACEMOUSE_SETTINGS,
    fujiGround,
    false,
    JAPAN_BOUNDS,
  );
  assert.equal(smFuji.y, 3776 + WORLD_BOUNDS.minAgl);

  const smExt = { x: 0, y: 12500, z: 0, yaw: 0, pitch: -20, roll: 0 };
  stepSpaceMouseCamera(
    smExt,
    { right: 0, forward: 0, up: 0, tiltUp: 0, rollRight: 0, twistRight: 0 },
    0.05,
    DEFAULT_SPACEMOUSE_SETTINGS,
    extremeGround,
    false,
    JAPAN_BOUNDS,
  );
  assert.equal(smExt.y, 13025);

  const affineFuji = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, fuji.x, 3700, fuji.z, 1];
  const decFuji = decomposeCameraAffine(affineFuji, fujiGround, { horizonLock: true, bounds: JAPAN_BOUNDS });
  assert.ok(decFuji && decFuji.y === 3776 + WORLD_BOUNDS.minAgl);

  const affineExt = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 12500, 0, 1];
  const decExt = decomposeCameraAffine(affineExt, extremeGround, { horizonLock: true, bounds: JAPAN_BOUNDS });
  assert.ok(decExt && decExt.y === 13025);

  // bird-flight: Golden Eagle soars cleanly over Mt. Fuji's 3,776 m summit up to 5,200 m
  const eagle = createInitialBirdState(
    { x: fuji.x, y: 4050, z: fuji.z },
    0,
    0,
    fujiGround,
    JAPAN_BOUNDS,
    1.5,
    fujiGround,
  );
  assert.ok(eagle.y >= 3776 + BIRD_MIN_CLEARANCE && eagle.y <= BIRD_CEILING);
  eagle.y = BIRD_CEILING - 80;
  for (let i = 0; i < 300; i++) {
    stepBirdFlight(
      eagle,
      { steerX: 0, steerY: 1, boost: true, speedMult: 3 },
      1 / 60,
      fujiGround,
      JAPAN_BOUNDS,
      fujiGround,
    );
  }
  assert.ok(eagle.y <= BIRD_CEILING + 1e-6 && eagle.y >= BIRD_CEILING - 20, `eagle ceiling y=${eagle.y}`);
  assert.ok(eagle.pitchDeg <= 1, `eagle pitch near ceiling=${eagle.pitchDeg}`);

  // bird-flight non-inversion guard on synthetic >5,200 m ground
  const highBird = createInitialBirdState({ x: 0, y: 6000, z: 0 }, 0, 0, () => 6000, JAPAN_BOUNDS);
  assert.ok(highBird.y >= 6000 + BIRD_MIN_CLEARANCE, `highBird.y=${highBird.y}`);
});

test('sky dome radius is 240,000 m and celestial.setLatitude shifts celestial pole elevation cleanly', () => {
  assert.equal(RADIUS, 240000);
  assert.equal(SKY_RADIUS, 240000);

  const env = createEnv();
  const cel = buildCelestial(env, 0.5);
  cel.setSidereal(0.8);

  const poleAltDeg = () => {
    // North Celestial Pole is +Z in equatorial coordinates
    const ncp = new THREE.Vector3(0, 0, 1).applyQuaternion(cel.group.quaternion).normalize();
    return (Math.asin(ncp.y) * 180) / Math.PI;
  };

  const kyotoAlt = poleAltDeg();
  assert.ok(Math.abs(kyotoAlt - 35.0116) < 0.01, `Kyoto pole alt=${kyotoAlt}`);

  // Tiny Kyoto latitude delta (<= 0.05 deg) is a no-op with identical quaternion
  const qBefore = cel.group.quaternion.clone();
  cel.setLatitude(ORIGIN.lat); // |35.0036 - 35.0116| = 0.008 <= 0.05
  assert.equal(cel.group.quaternion.equals(qBefore), true, 'zero-overhead no-op inside Kyoto');

  // Sapporo (43.06°N) raises pole star elevation to ~43.06°
  cel.setLatitude(43.06);
  assert.ok(Math.abs(poleAltDeg() - 43.06) < 0.01, `Sapporo pole alt=${poleAltDeg()}`);

  // Naha (26.21°N) lowers pole star elevation to ~26.21°
  cel.setLatitude(26.21);
  assert.ok(Math.abs(poleAltDeg() - 26.21) < 0.01, `Naha pole alt=${poleAltDeg()}`);
});

test('view-share encodes and decodes Tokyo, Sapporo, Naha, Yonaguni, and Cape Soya coordinates', () => {
  const spots = [
    { name: 'Tokyo', lat: 35.6812, lon: 139.7671, alt: 450 },
    { name: 'Sapporo', lat: 43.0618, lon: 141.3545, alt: 820 },
    { name: 'Naha', lat: 26.2124, lon: 127.6809, alt: 240 },
    { name: 'Mt. Fuji', lat: 35.3606, lon: 138.7274, alt: 5200 },
    { name: 'Cape Soya', lat: 45.5228, lon: 141.9366, alt: 12000 },
    { name: 'Yonaguni', lat: 24.4558, lon: 122.9336, alt: 300 },
  ];

  for (const s of spots) {
    const p = toLocal(s.lat, s.lon);
    const hash = encodeViewHash({
      v: 'free',
      m: 'free',
      fp: [p.x, s.alt, p.z],
      fb: 45,
      fk: -15,
    });
    assert.ok(hash.includes('fp='), `${s.name} should encode fp= in ${hash}`);
    const decoded = decodeViewHash(hash);
    assert.ok(decoded && decoded.m === 'free' && decoded.fp, `${s.name} should decode cleanly`);
    assert.ok(Math.abs(decoded.fp[0] - p.x) < 0.1, `${s.name} X mismatch`);
    assert.ok(Math.abs(decoded.fp[1] - s.alt) < 0.1, `${s.name} Y mismatch`);
    assert.ok(Math.abs(decoded.fp[2] - p.z) < 0.1, `${s.name} Z mismatch`);
  }

  // Out-of-envelope values beyond ±2,000,000 m or > 20,000 m altitude are still rejected
  assert.equal(decodeViewHash('#v=free&fp=2500000,200,0'), null);
  assert.equal(decodeViewHash('#v=free&fp=0,200,-2500000'), null);
  assert.equal(decodeViewHash('#v=free&fp=0,25000,0'), null);
  assert.equal(decodeViewHash('#v=free&fp=0,-100,0'), null);
});
