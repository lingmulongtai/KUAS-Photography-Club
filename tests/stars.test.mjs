import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import { KYOTO, localSiderealAngle } from '../src/scripts/hero/astro.ts';
import { bvToLinearRgb, parseStarCatalog } from '../src/scripts/hero/stars-data.ts';

function loadSkyModules() {
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export { RADIUS, buildCelestial, buildSkyDome, moonTint, starlightNightFactor } from './src/scripts/hero/sky.ts';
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
  new Function('require', 'module', 'exports', compiled)((id) => (id === 'three' ? THREE : require(id)), mod, mod.exports);
  return mod.exports;
}

const { createEnv, RADIUS, buildCelestial, buildSkyDome, moonTint, starlightNightFactor } = loadSkyModules();
const RAD = Math.PI / 180;

function horizontalFromRaDec(raDeg, decDeg, lstRad, latDeg = KYOTO.lat) {
  const ra = raDeg * RAD;
  const dec = decDeg * RAD;
  const phi = latDeg * RAD;
  const H = lstRad - ra;
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) + Math.PI;
  return { alt: alt / RAD, az: ((az / RAD) % 360 + 360) % 360 };
}

test('public/kyoto/stars.bin decodes clean Yale BSC5 catalog and aligns with Kyoto equatorial transform', () => {
  const bytes = new Uint8Array(readFileSync(new URL('../public/kyoto/stars.bin', import.meta.url)));
  const r = RADIUS * 0.9;
  const cat = parseStarCatalog(bytes, r);
  assert.ok(cat.count > 4500 && cat.count < 9000, `Expected >4500 naked-eye BSC5 stars, got ${cat.count}`);

  // Brightest star (index 0) is Sirius (RA 6h45m08.9s = 101.287 deg, Dec -16d42m58s = -16.716 deg)
  const sx = cat.positions[0] / r;
  const sy = cat.positions[1] / r;
  const sz = cat.positions[2] / r;
  assert.ok(Math.abs(Math.hypot(sx, sy, sz) - 1) < 0.001, 'unit vector length');
  const siriusRa = ((Math.atan2(sy, sx) / RAD) % 360 + 360) % 360;
  const siriusDec = Math.asin(sz) / RAD;
  assert.ok(Math.abs(siriusRa - 101.287) < 0.1, `Sirius RA mismatch: ${siriusRa}`);
  assert.ok(Math.abs(siriusDec - -16.716) < 0.1, `Sirius Dec mismatch: ${siriusDec}`);
  assert.ok(cat.magnitudes[0] > 0.98 && cat.magnitudes[0] <= 1, 'brightest star nears normalized magnitude 1');
  assert.equal(cat.faint[0], 0);

  // Verify Kyoto celestial sphere rotation places Polaris ~35 deg above north and Vega/Betelgeuse accurately
  const env = createEnv();
  const cel = buildCelestial(env, 1);
  cel.setCatalog(cat);
  const date = new Date('2026-10-15T12:00:00Z'); // 21:00 JST
  const lst = localSiderealAngle(date, KYOTO.lon);
  cel.setSidereal(lst);
  cel.group.updateMatrixWorld(true);

  const findNearestStar = (raDeg, decDeg) => {
    const tRa = raDeg * RAD;
    const tDec = decDeg * RAD;
    const tx = Math.cos(tDec) * Math.cos(tRa);
    const ty = Math.cos(tDec) * Math.sin(tRa);
    const tz = Math.sin(tDec);
    let best = -1;
    let bestDot = -2;
    for (let i = 0; i < cat.count; i++) {
      const d = (cat.positions[i * 3] * tx + cat.positions[i * 3 + 1] * ty + cat.positions[i * 3 + 2] * tz) / r;
      if (d > bestDot) {
        bestDot = d;
        best = i;
      }
    }
    return { index: best, dot: bestDot };
  };

  for (const star of [
    { name: 'Polaris', ra: (2 + 31 / 60 + 48.7 / 3600) * 15, dec: 89 + 15 / 60 + 51 / 3600 },
    { name: 'Vega', ra: (18 + 36 / 60 + 56.3 / 3600) * 15, dec: 38 + 47 / 60 + 1 / 3600 },
    { name: 'Betelgeuse', ra: (5 + 55 / 60 + 10.3 / 3600) * 15, dec: 7 + 24 / 60 + 25 / 3600 },
  ]) {
    const match = findNearestStar(star.ra, star.dec);
    assert.ok(match.dot > 0.9999, `${star.name} present in catalog (dot=${match.dot})`);
    const v = new THREE.Vector3(
      cat.positions[match.index * 3],
      cat.positions[match.index * 3 + 1],
      cat.positions[match.index * 3 + 2],
    ).applyQuaternion(cel.group.quaternion).normalize();
    const sceneAlt = Math.asin(v.y) / RAD;
    const sceneAz = ((Math.atan2(v.x, -v.z) / RAD) % 360 + 360) % 360;
    const expected = horizontalFromRaDec(star.ra, star.dec, lst);
    assert.ok(Math.abs(sceneAlt - expected.alt) < 0.08, `${star.name} altitude: ${sceneAlt} vs ${expected.alt}`);
    const azDiff = Math.abs(((sceneAz - expected.az + 540) % 360) - 180);
    assert.ok(azDiff < 0.25 || expected.alt > 88, `${star.name} azimuth: ${sceneAz} vs ${expected.az}`);
  }
});

test('bvToLinearRgb differentiates hot blue stars from cool red giants and handles missing B-V', () => {
  const hot = bvToLinearRgb(-0.2, 1);
  const cool = bvToLinearRgb(1.6, 6);
  const fallbackM = bvToLinearRgb(null, 6);
  assert.ok(hot[2] > hot[0], 'hot B/O star is blue-heavy');
  assert.ok(cool[0] > cool[2] * 1.4, 'cool M/K star is warm red-amber');
  assert.ok(fallbackM[0] > fallbackM[2]);
});

test('moonTint reddens low horizon moons smoothly and skyDome/celestial expose new uniforms', () => {
  const low = moonTint(0);
  const high = moonTint(30);
  assert.ok(low[0] > low[1] && low[1] > low[2], 'horizon moon shifts toward amber/red');
  assert.ok(high[2] > 0.9 && low[2] < high[2] * 0.4, 'high moon returns to silver ivory');

  const env = createEnv();
  const dome = buildSkyDome(env);
  assert.ok(dome.uniforms.uMoonTint.value instanceof THREE.Vector3);
  const cel = buildCelestial(env, 0.8);
  cel.setBoost(0.75);
  assert.equal(cel.starUniforms.uStarBoost.value, 0.75);
});

test('starlightNightFactor activates strictly at night and shaders/scene avoid inverted smoothstep', () => {
  assert.equal(starlightNightFactor(-20), 1);
  assert.equal(starlightNightFactor(0), 0);
  assert.equal(starlightNightFactor(30), 0);
  const mid = starlightNightFactor(-5);
  assert.ok(mid > 0 && mid < 1, `expected twilight transition in (0, 1), got ${mid}`);

  const sceneSrc = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  const skySrc = readFileSync(new URL('../src/scripts/hero/sky.ts', import.meta.url), 'utf8');
  const heroSrc = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  assert.match(sceneSrc, /const starlightNight = starlightNightFactor\(alt\);/);
  assert.doesNotMatch(sceneSrc, /starlightEnabled/);
  assert.doesNotMatch(heroSrc, /data-starlight-toggle/);
  assert.doesNotMatch(sceneSrc, /smoothstep\(alt,\s*-1,\s*-9\)/);
  assert.doesNotMatch(skySrc, /smoothstep\(\.35,\s*\.02/);
});
