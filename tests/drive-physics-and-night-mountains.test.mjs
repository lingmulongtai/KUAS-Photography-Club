import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  createDriveChaseCamera,
  createInitialDriveState,
  findClearDriveSpot,
  orbitDriveChaseCamera,
  playDriveImpactSound,
  stepDriveChaseCamera,
  stepDriveMode,
} from '../src/scripts/hero/drive-mode.ts';

function makeEastWallCollider(wallX = 10) {
  return {
    resolveSphere(pos, radius) {
      if (pos.x + radius > wallX && pos.x - radius < wallX + 8) {
        const push = wallX - radius - pos.x;
        pos.x = wallX - radius;
        return {
          hit: true,
          hitSide: true,
          hitTop: false,
          hitBottom: false,
          nx: -1,
          ny: 0,
          nz: 0,
          penetration: Math.abs(push),
          pushX: push,
          pushY: 0,
          pushZ: 0,
          roofY: -Infinity,
        };
      }
      return {
        hit: false,
        hitSide: false,
        hitTop: false,
        hitBottom: false,
        nx: 0,
        ny: 0,
        nz: 0,
        penetration: 0,
        pushX: 0,
        pushY: 0,
        pushZ: 0,
        roofY: -Infinity,
      };
    },
    sweepSphere(from, to, radius) {
      return this.resolveSphere(to, radius);
    },
    raycastSpringArm(from, to) {
      if (from.x < wallX && to.x >= wallX) {
        const t = Math.max(0, Math.min(1, (wallX - from.x) / (to.x - from.x)));
        return { hit: true, t, x: wallX, y: from.y, z: from.z, nx: -1, ny: 0, nz: 0 };
      }
      return { hit: false, t: 1, x: to.x, y: to.y, z: to.z, nx: 0, ny: 0, nz: 0 };
    },
    roofHeightAt() {
      return null;
    },
  };
}

test('Multi-hull bumper collision prevents hood clipping, bounces with restitution, and deflects yaw on oblique corner graze', () => {
  const flatGround = () => 40;
  const wall = makeEastWallCollider(10);
  const impacts = [];

  // 1. Head-on impact at 14 m/s heading East (+X): front bumper (+1.34 m + 0.94 m radius = 2.28 m) never clips x=10
  const st = createInitialDriveState({ x: 5, z: 0 }, 90, flatGround);
  st.x = 7.4;
  st.yawDeg = 90;
  st.speed = 14;
  st.vx = 14;
  st.vz = 0;

  stepDriveMode(
    st,
    { throttle: 0, steer: 0, boost: false, brake: false },
    0.04,
    flatGround,
    [-34000, -19000, 13000, 20000],
    wall,
    1,
    1,
    { onImpact: (intensity, kind) => impacts.push({ intensity, kind }) },
  );

  assert.ok(st.x <= 10 - 2.20, `front bumper must stay clear of wall x=10 (got car center x=${st.x.toFixed(2)})`);
  assert.ok(st.speed < -1.5, `head-on crash at 14 m/s must bounce backward with restitution (got speed=${st.speed.toFixed(2)})`);
  assert.ok(st.impactIntensity > 0.4, `expected impact intensity > 0.4, got ${st.impactIntensity}`);
  assert.ok(impacts.some((e) => e.kind === 'wall' && e.intensity > 0.4), 'wall impact callback fired');
  assert.ok(Math.abs(st.suspPitchVel) > 5 || Math.abs(st.suspBounceVel) > 0.2, 'crash kicks chassis suspension');

  // 2. Oblique 30-deg graze into East wall (heading NE = 30 deg): front corner clips East wall -> lever-arm torque
  //    deflects nose counter-clockwise (parallel to wall, yawRateDeg < 0) while preserving Northward wall slide!
  const obl = createInitialDriveState({ x: 5, z: 0 }, 30, flatGround);
  obl.x = 8.35;
  obl.z = 0;
  obl.yawDeg = 30;
  const rad30 = (30 * Math.PI) / 180;
  obl.speed = 14;
  obl.vx = Math.sin(rad30) * 14;
  obl.vz = -Math.cos(rad30) * 14;

  stepDriveMode(obl, { throttle: 0.2, steer: 0, boost: false, brake: false }, 0.04, flatGround, [-34000, -19000, 13000, 20000], wall);
  assert.ok(obl.yawRateDeg < -5, `front-right wall graze must deflect nose counter-clockwise (got yawRateDeg=${obl.yawRateDeg.toFixed(2)})`);
  assert.ok(obl.vz < -5, `oblique wall graze must preserve smooth tangential Northward slide (got vz=${obl.vz.toFixed(2)})`);
});

test('Progressive steering tames brief taps while brake-to-reverse hysteresis prevents accidental snap-reverse', () => {
  const flatGround = () => 40;
  const st = createInitialDriveState({ x: 0, z: 0 }, 0, flatGround);
  st.speed = 16;
  st.vx = 0;
  st.vz = -16;

  // Brief 0.12 s tap of D at 16 m/s (58 km/h) should produce a gentle lane adjustment (< 6 deg), not a 25 deg swerve
  for (let i = 0; i < 3; i++) {
    stepDriveMode(st, { throttle: 0.5, steer: 1, boost: false, brake: false }, 0.04, flatGround);
  }
  assert.ok(st.yawDeg > 0.3 && st.yawDeg < 6.0, `brief steer tap at 58 km/h should turn gently (got ${st.yawDeg.toFixed(2)} deg)`);

  // Brake cleanly from forward speed -> holds briefly at 0 m/s before flipping into reverse
  st.speed = 3.0;
  st.vx = 0;
  st.vz = -3.0;
  st.yawDeg = 0;
  for (let i = 0; i < 5; i++) {
    stepDriveMode(st, { throttle: -1, steer: 0, boost: false, brake: false }, 0.04, flatGround);
  }
  assert.ok(st.speed >= -0.01, `braking to stop must pause at 0 m/s before reversing (got speed=${st.speed.toFixed(2)})`);
  assert.equal(st.reversing, false);

  // Continuing to hold S past the 0.20 s dwell engages reverse smoothly
  for (let i = 0; i < 12; i++) {
    stepDriveMode(st, { throttle: -1, steer: 0, boost: false, brake: false }, 0.04, flatGround);
  }
  assert.ok(st.speed < -1.5 && st.reversing, `holding S after dwell must engage reverse (got speed=${st.speed.toFixed(2)})`);
});

test('Water barrier blocks driving into rivers while clear spawn avoids water and cliffs', () => {
  const flatGround = () => 40;
  const riverEastOfX6 = (x) => x > 6;
  const impacts = [];

  // Spawn inside river relocates onto dry western bank
  const spot = findClearDriveSpot(12, 0, 90, flatGround, undefined, 1, 1, riverEastOfX6);
  assert.ok(spot.x <= 6, `findClearDriveSpot must escape river x>6 (got x=${spot.x.toFixed(2)})`);

  // Driving East toward river x>6 under sustained FULL THROTTLE (60 steps = 2.4 s) must NEVER creep into water!
  const st = createInitialDriveState({ x: 2, z: 0 }, 90, flatGround, [-34000, -19000, 13000, 20000], undefined, 'chase', 0, 1, 1, riverEastOfX6);
  st.x = 4.2;
  st.yawDeg = 90;
  st.speed = 10;
  st.vx = 10;
  st.vz = 0;
  for (let i = 0; i < 60; i++) {
    stepDriveMode(
      st,
      { throttle: 1, steer: 0, boost: true, brake: false },
      0.04,
      flatGround,
      [-34000, -19000, 13000, 20000],
      undefined,
      1,
      1,
      { isWater: riverEastOfX6, onImpact: (intensity, kind) => impacts.push({ intensity, kind }) },
    );
  }
  assert.ok(st.x <= 6.0 - 1.35, `sustained full throttle must NEVER creep hull into river x>6 (got center x=${st.x.toFixed(2)})`);
  assert.ok(impacts.some((e) => e.kind === 'water'), 'water guardrail impact fired');

  // Reversing West into river x<-6 must also block the rear bumper cleanly
  const riverWestOfNeg6 = (x) => x < -6;
  const rev = createInitialDriveState({ x: -2, z: 0 }, 90, flatGround, [-34000, -19000, 13000, 20000], undefined, 'chase', 0, 1, 1, riverWestOfNeg6);
  rev.x = -4.2;
  rev.yawDeg = 90;
  rev.speed = -6;
  rev.vx = -6;
  rev.vz = 0;
  for (let i = 0; i < 30; i++) {
    stepDriveMode(
      rev,
      { throttle: -1, steer: 0, boost: false, brake: false },
      0.04,
      flatGround,
      [-34000, -19000, 13000, 20000],
      undefined,
      1,
      1,
      { isWater: riverWestOfNeg6 },
    );
  }
  assert.ok(rev.x >= -6.0 + 1.25, `reversing into river must hold rear bumper strictly dry (got center x=${rev.x.toFixed(2)})`);

  // Steep 45-deg cliff barrier (z < -10 rises 1 m per 1 m) prevents climbing sheer mountain walls
  const cliffGround = (_x, z) => (z < -10 ? 40 + (-10 - z) * 1.05 : 40);
  const climber = createInitialDriveState({ x: 0, z: 0 }, 0, cliffGround);
  climber.z = -7.5;
  climber.speed = 12;
  climber.vz = -12;
  for (let i = 0; i < 15; i++) {
    stepDriveMode(climber, { throttle: 1, steer: 0, boost: false, brake: false }, 0.04, cliffGround);
  }
  assert.ok(climber.z > -12.5, `steep >32 deg cliff barrier must block vertical mountainside climb (got z=${climber.z.toFixed(2)})`);

  // Safe impact sound call in Node headless environment
  playDriveImpactSound(0.7, 'wall', true);
  playDriveImpactSound(0.7, 'curb', false);
});

test('Chase camera auto-recenters while driving forward and applies corner look-ahead', () => {
  const flatGround = () => 40;
  const st = createInitialDriveState({ x: 0, z: 0 }, 0, flatGround);
  const chase = createDriveChaseCamera(st, flatGround);

  orbitDriveChaseCamera(chase, 50, 15, 'chase');
  assert.equal(chase.orbitYawDeg, 50);

  // Driving forward without holding orbit drag smoothly recenters after ~1.6 s dwell
  st.speed = 12;
  st.vz = -12;
  for (let i = 0; i < 90; i++) {
    stepDriveChaseCamera(chase, st, 0.04, flatGround, false, undefined, 1, 1, false, false);
  }
  assert.ok(Math.abs(chase.orbitYawDeg) < 10, `chase orbit should smoothly auto-recenter while driving (got ${chase.orbitYawDeg.toFixed(2)} deg)`);

  // Active right turn produces positive corner look-ahead yaw
  chase.orbitYawDeg = 0;
  st.steerAngleRad = 0.25;
  for (let i = 0; i < 20; i++) {
    stepDriveChaseCamera(chase, st, 0.04, flatGround, false, undefined, 1, 1, false, false);
  }
  assert.ok(chase.lookAheadYawDeg > 2, `right turn must swing chase look-ahead clockwise (got ${chase.lookAheadYawDeg.toFixed(2)} deg)`);
});

test('Night mountain shaders reject faceted forested ridges across all 4 terrain shaders and Kiyomizu beam aims skyward', () => {
  const voxelTerrain = readFileSync('src/scripts/hero/voxel/voxel-terrain.ts', 'utf8');
  const legacyTerrain = readFileSync('src/scripts/hero/terrain.ts', 'utf8');
  const regionalGround = readFileSync('src/scripts/hero/regional-ground.ts', 'utf8');
  const nationwideGround = readFileSync('src/scripts/hero/nationwide-ground.ts', 'utf8');
  const kiyomizuBeam = readFileSync('src/scripts/hero/kiyomizu-beam.ts', 'utf8');

  assert.match(voxelTerrain, /clamp\(fwWorld \* \.6,\s*\.12,\s*14\.\)/, 'voxel-terrain caps road SDF AA strictly below 32 m no-road sentinel');
  assert.match(voxelTerrain, /emit \*= max\(core,\s*detailed\) \* roadRetain \* nightRoadGate;/, 'voxel-terrain zeroes road SDF emit outside mapped road boxes');
  assert.match(voxelTerrain, /smoothstep\(\.968,\s*\.994,\s*n\.y\)/, 'voxel-terrain restricts fallback night lights to flat valley floors');
  assert.match(voxelTerrain, /oOliveForest/, 'voxel-terrain suppresses dark olive mountain canopy in fallback night lights');
  assert.doesNotMatch(voxelTerrain, /mix\(320\.,\s*460\.,\s*oInTamba\)/, 'voxel-terrain no longer lights 460 m mountain ridges');

  assert.match(legacyTerrain, /clamp\(fp \* \.6,\s*\.12,\s*14\.\)/, 'terrain.ts caps road SDF AA strictly below 32 m no-road sentinel');
  assert.match(legacyTerrain, /emit \*= max\(core,\s*detailed\) \* roadRetain \* nightRoadGate;/, 'terrain.ts zeroes road SDF emit outside mapped road boxes');
  assert.match(legacyTerrain, /smoothstep\(\.968,\s*\.994,\s*n\.y\)/, 'terrain.ts restricts fallback night lights to flat valley floors');
  assert.match(regionalGround, /smoothstep\(\.965,\s*\.993,\s*n\.y\)/, 'regional-ground restricts urban night lights to flat valley floors');
  assert.match(nationwideGround, /smoothstep\(0\.962,\s*0\.992,\s*geomN\.y\)/, 'nationwide-ground restricts urban night lights to flat basins');

  assert.match(kiyomizuBeam, /length=1850/, 'Kiyomizu beam stays compact instead of slicing 4.5 km across Kyoto');
  assert.match(kiyomizuBeam, /altFade/, 'Kiyomizu beam fades gracefully at high overview altitudes');
  assert.match(kiyomizuBeam, /pow\(max\(1e-5,/, 'Kiyomizu beam avoids pow(0) GLSL UB');
});
