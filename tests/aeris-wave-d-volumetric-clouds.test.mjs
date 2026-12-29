import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HIGH_CLOUD_GLSL, HIGH_CLOUD_V2_GLSL } from '../src/scripts/hero/high-clouds.ts';

test('Wave D (High Clouds V2): keeps frozen legacy HIGH_CLOUD_GLSL intact & adds two-sided FL180+ visibility + graze fade + afterglow', () => {
  // Legacy HIGH_CLOUD_GLSL stays untouched for clouds.ts v2=false SHA-256 byte-identity
  assert.match(HIGH_CLOUD_GLSL, /if \(rd\.y < \.002 \|\| ro\.y > y/);
  assert.doesNotMatch(HIGH_CLOUD_GLSL, /compositeHighClouds/);

  // Enhanced HIGH_CLOUD_V2_GLSL supports two-sided intersection, smooth altitude crossing + graze fade,
  // sunset coral underside afterglow, cirrus ice-crystal aureole & exact high-altitude compositing order
  assert.match(HIGH_CLOUD_V2_GLSL, /float dy = y - ro\.y;/);
  assert.match(HIGH_CLOUD_V2_GLSL, /if \(dy \* rd\.y <= 0\. \|\| abs\(rd\.y\) < \.002/);
  assert.match(HIGH_CLOUD_V2_GLSL, /float sheetFade = smoothstep\(25\., 260\., abs\(dy\)\);/);
  assert.match(HIGH_CLOUD_V2_GLSL, /smoothstep\(\.002, \.012, abs\(rd\.y\)\)/);
  assert.match(HIGH_CLOUD_V2_GLSL, /float afterglow =/);
  assert.match(HIGH_CLOUD_V2_GLSL, /float iceGlint =/);
  assert.match(HIGH_CLOUD_V2_GLSL, /vec4 compositeHighClouds\(/);
});

test('Wave D (Volumetric Clouds V2): backlit silver-lining, live dusk underside bounce & high-alt haze with 0 extra march steps', () => {
  const src = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  assert.match(src, /HIGH_CLOUD_V2_GLSL/);
  assert.match(src, /float backlitRimPhase = pow\(clamp\(mu, 0\., 1\.\), 8\.0\)/);
  assert.match(src, /float duskBounceAmt =/);
  assert.match(src, /float rimEdge = exp\(-od \* 1\.12\)/);
  assert.match(src, /float altHazeScale = mix\(1\.0, 1\.55, smoothstep\(1200\., 5500\., ro\.y\)\);/);
  assert.match(src, /compositeHighClouds\(/);
  // Dusk bounce MUST be additive (not trapped inside else-if behind uCity > .001)
  assert.doesNotMatch(src, /else\s+if\s*\(\s*duskBounceAmt/);
  assert.match(src, /if\s*\(\s*duskBounceAmt > \.005\s*\)\s*\{[\s\S]*?below \+=/);
  // Iteration budget stays strictly unchanged (0 extra raymarch steps!)
  assert.match(src, /const int MAX_ITERS = 280;/);
  assert.match(src, /const int MAX_ITERS = 200;/);
  assert.match(src, /int sunSteps = min\(min\(uMarchSteps, uV2SunSteps\), 5\);/);

  // Composite passes cleanly switch between HIGH_CLOUD_V2_GLSL and legacy HIGH_CLOUD_GLSL via CLOUDS_V2 define
  for (const file of ['src/scripts/hero/cloud-blur.ts', 'src/scripts/hero/cloud-history.ts']) {
    const cSrc = fs.readFileSync(path.resolve(file), 'utf8');
    assert.match(cSrc, /const isV2 = Boolean\(original\.defines\?\.CLOUDS_V2\);/, `${file} must branch on CLOUDS_V2`);
    assert.match(cSrc, /isV2 \? HIGH_CLOUD_V2_GLSL : HIGH_CLOUD_GLSL/, `${file} must preserve legacy ?clouds2=0 fallback`);
    assert.match(cSrc, /compositeHighClouds\(/, `${file} must use compositeHighClouds for v2`);
  }
  const blurSrc = fs.readFileSync(path.resolve('src/scripts/hero/cloud-blur.ts'), 'utf8');
  assert.match(blurSrc, /sceneDist >= 1e8 \? 1\. : slabVis/, 'high-altitude timelapse scrub preserves open-sky high clouds');
});

test('Wave D (Stratospheric Sky & Sunset Starburst Gate): weather/reflection-safe stratosphere + clean sunset sky', () => {
  const skySrc = fs.readFileSync(path.resolve('src/scripts/hero/sky.ts'), 'utf8');
  assert.match(skySrc, /float altStrat = smoothstep\(1400\., 9500\., cameraPosition\.y\) \* smoothstep\(\.00, \.14, uSunDir\.y\) \* \(1\. - uReflectPass\);/);
  assert.match(skySrc, /float horLuma = clamp\(dot\(uHorizon,/);
  assert.match(skySrc, /float limbBand = smoothstep\(-\.06, \.01, dir\.y\) \* \(1\. - smoothstep\(\.01, \.13, dir\.y\)\);/);

  const sbSrc = fs.readFileSync(path.resolve('src/scripts/hero/starburst.ts'), 'utf8');
  assert.match(sbSrc, /float starSkyMask = 1\.0 - smoothstep\(-0\.10, -0\.04, uSunDir\.y\);/);
  assert.match(sbSrc, /smoothstep\(0\.05, 0\.32, skyField\) \* starSkyMask;/);

  // Verify zero inverted numeric smoothstep(a, b, ...) where a >= b across all modified Wave D shaders
  for (const file of [
    'src/scripts/hero/high-clouds.ts',
    'src/scripts/hero/clouds-v2-shader.ts',
    'src/scripts/hero/cloud-blur.ts',
    'src/scripts/hero/cloud-history.ts',
    'src/scripts/hero/sky.ts',
    'src/scripts/hero/starburst.ts',
  ]) {
    const s = fs.readFileSync(path.resolve(file), 'utf8');
    const matches = [...s.matchAll(/smoothstep\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g)];
    for (const m of matches) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      assert.ok(a < b, `${file}: smoothstep(${m[1]}, ${m[2]}) has inverted bounds`);
    }
  }
});
