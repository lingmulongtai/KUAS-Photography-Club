import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import * as THREE from 'three';

import { createLook, lookAt } from '../src/scripts/hero/palette.ts';
import { apertureToStarburstScale } from '../src/scripts/hero/film-look.ts';
import { HIGH_CLOUD_GLSL, HIGH_CLOUD_V2_GLSL } from '../src/scripts/hero/high-clouds.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const readHero = (name) => fs.readFileSync(path.join(ROOT, 'src/scripts/hero', name), 'utf8');

function loadSkyModule() {
  const compiled = buildSync({
    stdin: {
      resolveDir: ROOT,
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export { buildSkyDome } from './src/scripts/hero/sky.ts';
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

function assertNoInvertedSmoothstep(label, src) {
  for (const m of src.matchAll(/smoothstep\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    assert.ok(a < b, `${label}: inverted numeric smoothstep(${m[1]}, ${m[2]}, ...)`);
  }
}

test('palette.ts sunset/golden-hour keyframes separate cool slate-cerulean mid-sky from golden-apricot horizon', () => {
  const look = createLook();

  const expected = [
    { alt: -1, glowAmt: 1.12, sunAmt: 0.45, cloudAmt: 1.50 },
    { alt: 2, glowAmt: 1.18, sunAmt: 1.95, cloudAmt: 1.65 },
    { alt: 6, glowAmt: 0.85, sunAmt: 2.65, cloudAmt: 1.42 },
  ];

  for (const spec of expected) {
    lookAt(spec.alt, look);
    assert.ok(Math.abs(look.glowAmt - spec.glowAmt) < 1e-6, `alt=${spec.alt} glowAmt`);
    assert.ok(Math.abs(look.sunAmt - spec.sunAmt) < 1e-6, `alt=${spec.alt} sunAmt`);
    assert.ok(Math.abs(look.cloudAmt - spec.cloudAmt) < 1e-6, `alt=${spec.alt} cloudAmt`);

    // Mid-sky must be genuinely cool slate-cerulean (blue strictly > red), never muddy mauve/pink
    assert.ok(
      look.mid.b > look.mid.r * 1.6,
      `alt=${spec.alt} mid-sky should be cool cerulean (r=${look.mid.r.toFixed(3)}, b=${look.mid.b.toFixed(3)})`,
    );
    // Horizon must stay luminous warm golden-apricot (red > green > blue)
    assert.ok(
      look.horizon.r > look.horizon.g && look.horizon.g > look.horizon.b,
      `alt=${spec.alt} horizon should be warm golden-apricot`,
    );
    // Zenith stays deeper cool blue than mid-sky
    assert.ok(look.zenith.b > look.zenith.r * 2.0 && look.zenith.b < look.mid.b * 1.2);
  }

  // Night and midday keyframes remain smooth and natural
  const night = lookAt(-18, createLook());
  assert.equal(night.sunAmt, 0);
  assert.equal(night.stars, 1);

  const midday = lookAt(30, createLook());
  assert.ok(midday.mid.b > midday.mid.r * 2.0);
  assert.ok(midday.sunAmt >= 3.0);
});

test('sky.ts renders multi-layer photographic sun core, tight corona, Mie aureole, horizon ribbon & reflection attenuation', () => {
  const { createEnv, buildSkyDome } = loadSkyModule();
  const dome = buildSkyDome(createEnv());
  const frag = dome.mesh.material.fragmentShader;

  assert.match(frag, /float sunAng = acos\(clamp\(cosA, -1\.0, 1\.0\)\);/);
  assert.match(frag, /float lowSun = 1\.0 - smoothstep\(0\.02, 0\.24, uSunDir\.y\);/);
  assert.match(frag, /float sunVis = smoothstep\(-0\.04, 0\.03, uSunDir\.y\);/);
  assert.match(frag, /float sunR = mix\(0\.0086, 0\.0130, lowSun\);/);
  assert.match(frag, /float discT = clamp\(sunAng \/ sunR, 0\.0, 1\.0\);/);
  assert.match(frag, /pow\(max\(1\.0 - discT \* discT, 0\.0\), 0\.32\)/);
  assert.match(frag, /mix\(10\.5, 16\.0, lowSun\)/);
  assert.match(frag, /exp\(-sunAng \* mix\(50\.0, 28\.0, lowSun\)\) \* mix\(0\.55, 1\.35, lowSun\)/);
  assert.match(frag, /exp\(-sunAng \* mix\(10\.5, 5\.2, lowSun\)\) \* mix\(0\.14, 0\.42, lowSun\)/);
  assert.match(frag, /exp\(-abs\(dir\.y - max\(uSunDir\.y, 0\.0\)\) \* 10\.5\)/);
  assert.match(frag, /mix\(1\.0, 0\.42, uReflectPass\)/);
  // Preserves existing contracts
  assert.match(frag, /skyBackground\(dir\)/);
  assert.match(frag, /addHighSkyContrailsAndCirrus\(/);
  assert.match(frag, /addSkyAtmosphericOptics\(/);
  assertNoInvertedSmoothstep('sky.ts', readHero('sky.ts'));

  dome.mesh.geometry.dispose();
  dome.mesh.material.dispose();
});

test('post.ts FinishShader Step 6 and starburst.ts compositeMat deliver wide-aperture veiling glare and restrained default spikes', () => {
  const postSrc = readHero('post.ts');
  const sbSrc = readHero('starburst.ts');

  const finishStart = postSrc.indexOf('const FinishShader = {');
  const finishEnd = postSrc.indexOf('class FusedFinalPass');
  assert.ok(finishStart > 0 && finishEnd > finishStart);
  const finishBlock = postSrc.slice(finishStart, finishEnd);

  // Sampler budget stays <= 8 in FinishShader
  const samplerMatches = [...finishBlock.matchAll(/\buniform\s+sampler2D\s+\w+\s*;/g)];
  assert.ok(samplerMatches.length <= 8, `FinishShader sampler count ${samplerMatches.length} must stay <= 8`);

  for (const [label, src] of [
    ['post.ts FinishShader', finishBlock],
    ['starburst.ts compositeMat', sbSrc.slice(sbSrc.indexOf('const compositeMat ='))],
  ]) {
    assert.match(src, /if \(r < 0\.92\)/, `${label} extends glare reach to r < 0.92`);
    assert.match(src, /float ang = \(r > 1e-5 \? atan\(d\.y, d\.x\) : 0\.0\) - uSunRot;/, `${label} guards atan(0,0) at exact sun center`);
    assert.match(src, /float outerFade = 1\.0 - smoothstep\(0\.68, 0\.92, r\);/, `${label} feathers outer glare cleanly`);
    assert.match(src, /exp\(-r \* 28\.0\) \* mix\(0\.42, 0\.72, golden\)/, `${label} tight incandescent core glow`);
    assert.match(src, /exp\(-r \* 7\.8\) \* mix\(0\.18, 0\.42, golden\)/, `${label} golden edge-wrap halo`);
    assert.match(src, /exp\(-r \* 3\.8\) \* mix\(0\.035, 0\.11, golden\)/, `${label} tightened molten-amber lens veiling glare`);
    assert.match(src, /mix\(baseHue, vec3\(1\.0, 0\.66, 0\.28\), golden \* 0\.65\)/, `${label} rich molten amber-gold tint on edgeHalo & veilGlare`);
    assert.match(
      src,
      /float spikeGain = mix\(0\.08, 1\.0, smoothstep\(1\.12, 2\.25, uSunIntensity\)\);/,
      `${label} suppresses spikes at open/default aperture and unlocks them when stopped down`,
    );
    assert.match(src, /float lenMain = mix\(0\.18, 0\.52, spikeGain\);/, `${label} compacts default spike length`);
    assertNoInvertedSmoothstep(label, src);
  }

  // Verify aperture-linked spike response curve across f/2.8..f/16
  const spikeGainAt = (fStop) => {
    const inten = apertureToStarburstScale(fStop);
    const t = Math.max(0, Math.min(1, (inten - 1.12) / (2.25 - 1.12)));
    const s = t * t * (3 - 2 * t);
    return 0.08 + (1.0 - 0.08) * s;
  };
  assert.equal(spikeGainAt(2.8), 0.08, 'wide-open f/2.8 suppresses laser spikes');
  assert.equal(spikeGainAt(8), 0.08, 'default f/8 keeps spikes whisper-subtle');
  assert.ok(spikeGainAt(11) > 0.15, 'stopped-down f/11 starts revealing sunstars');
  assert.ok(spikeGainAt(16) > 0.65, 'stopped-down f/16 reveals bold photographic sunstars');
});

test('clouds-v2-shader.ts and HIGH_CLOUD_V2_GLSL enrich sunset dual-tone underside glow with zero extra march-loop cost', () => {
  const v2Src = readHero('clouds-v2-shader.ts');
  const loopIdx = v2Src.indexOf('for (int i = 0; i < MAX_ITERS; ++i)');
  assert.ok(loopIdx > 0);
  const preLoop = v2Src.slice(0, loopIdx);
  const inLoop = v2Src.slice(loopIdx);

  // Hoisted outside raymarch loop (zero per-step trig/phase overhead)
  assert.match(preLoop, /float sunFaceWarmth = mix\(0\.62, 1\.38, clamp\(mu \* 0\.5 \+ 0\.5, 0\.0, 1\.0\)\);/);
  assert.match(preLoop, /float rimGain = mix\(\.62, \.92, max\(goldenAmt, duskRoseAmt\)\);/);
  assert.match(preLoop, /vec3 shadowSunsetTint =[\s\S]*?vec3\(\.66, \.74, 1\.14\)/);
  assert.match(preLoop, /vec3 horizonBounceCol =[\s\S]*?sunFaceWarmth/);
  assert.match(inLoop, /rimEdge \* backlitRimPhase \* rimGain/);
  assert.doesNotMatch(inLoop, /\bhg\s*\(/, 'zero hg() calls inside cloud raymarch loop');

  const coordToMain = v2Src.slice(v2Src.indexOf('vec3 cloudCoordV2'), v2Src.indexOf('void main()'));
  assert.doesNotMatch(coordToMain, /\buTime\b/, 'zero uTime in convective cloud geometry');

  // HIGH_CLOUD_V2_GLSL enhanced sunset salmon-gold afterglow & iceGlint; frozen HIGH_CLOUD_GLSL untouched
  assert.match(HIGH_CLOUD_V2_GLSL, /float sunDirWarm =/);
  assert.match(HIGH_CLOUD_V2_GLSL, /float sunsetLumaBoost =/);
  assert.match(HIGH_CLOUD_V2_GLSL, /vec3 coolShadowAmb =/);
  assert.match(HIGH_CLOUD_V2_GLSL, /float iceGlint =/);
  assert.doesNotMatch(HIGH_CLOUD_GLSL, /sunDirWarm|sunsetLumaBoost|coolShadowAmb/);

  assertNoInvertedSmoothstep('clouds-v2-shader.ts', v2Src);
  assertNoInvertedSmoothstep('HIGH_CLOUD_V2_GLSL', HIGH_CLOUD_V2_GLSL);
});
