import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import * as THREE from 'three';

import { CLOUD_SHADOW_GLSL } from '../src/scripts/hero/env.ts';
import { HIGH_CLOUD_GLSL, HIGH_CLOUD_V2_GLSL } from '../src/scripts/hero/high-clouds.ts';
import { VOXEL_BUILDING_FS, VOXEL_BUILDING_STEADY_FS } from '../src/scripts/hero/voxel/voxel-buildings.ts';
import { buildJapaneseStreetKitAsync } from '../src/scripts/hero/japanese-street-kit.ts';
import { LINE } from '../src/scripts/hero/lines-data.ts';

function createMockEnv() {
  return {
    uTime: { value: 0 },
    uCity: { value: 0 },
    uLit: { value: 1 },
    uClock: { value: 0.5 },
    uSunDir: { value: new THREE.Vector3(0.4, 0.7, -0.5).normalize() },
    uSunCol: { value: new THREE.Color(1, 0.96, 0.9) },
    uSkyCol: { value: new THREE.Color(0.55, 0.72, 0.92) },
    uGroundCol: { value: new THREE.Color(0.25, 0.28, 0.30) },
    uHorizon: { value: new THREE.Color(0.75, 0.85, 0.95) },
    uZenith: { value: new THREE.Color(0.2, 0.45, 0.8) },
    uHaze: { value: 0.0001 },
    uFogCol: { value: new THREE.Color(0.75, 0.85, 0.95) },
    uSpring: { value: 1 },
    uSummer: { value: 0 },
    uAutumn: { value: 0 },
    uSnow: { value: 0 },
    uSnowLatScale: { value: 1 },
    uSnowAltFloor: { value: 90 },
    uWetness: { value: 0 },
    uValleyMist: { value: 0 },
    uValleyMistColor: { value: new THREE.Color(0.7, 0.8, 0.9) },
    uValleyMistCeiling: { value: 80 },
    uValleyMistBase: { value: 20 },
    uValleyMistDensity: { value: 0 },
    uCloudShadowCover: { value: 0.45 },
    uCloudShadowWind: { value: new THREE.Vector2(0, 0) },
    uCloudShadowSun: { value: new THREE.Vector3(0, 1, 0) },
    uCloudShadowBlur: { value: new THREE.Vector2(0, 0) },
    uShadowMap: { value: null },
    uShadowMatrix: { value: new THREE.Matrix4() },
    uShadowOn: { value: 0 },
    uShadowSoft: { value: 1 },
    uShadowRegion: { value: new THREE.Vector4(-1000, -1000, 1000, 1000) },
    uReflectPass: { value: 0 },
    uAurora: { value: 0 },
    uHighlight: { value: 1 },
    uCampusDetail: { value: 0 },
    uBuilt: { value: null },
    uBuiltBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uRegionBuilt: { value: null },
    uRegionBuiltBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uScale: { value: 600 },
    uDpr: { value: 1 },
  };
}

test('Wave T clouds: v2 convective boiling uses integer-wrapped uConvectPhase, decoupled cross-wind cirrus, and zero inverted smoothstep', () => {
  const v2Fs = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  // Independent uConvectPhase freezes cleanly under reducedMotion & drives boiling even in calm wind;
  // 320 * 0.0625 = 20.0 exact integer UV wrap (and 20.0 * 0.85 = 17.0 on legacy 48^3 fallback)
  assert.match(v2Fs, /uniform float uConvectPhase;/);
  assert.match(v2Fs, /float boilPhase = mod\(uConvectPhase \* \.036, 320\.0\);/);
  assert.match(v2Fs, /boilPhase \* \.0625/);
  // Decoupled 32° cross-wind upper cirrus jet stream in HIGH_CLOUD_V2_GLSL ONLY (legacy HIGH_CLOUD_GLSL stays frozen)
  assert.match(HIGH_CLOUD_V2_GLSL, /vec2 upperWind = cirrus \? \(mat2\(\.848, -\.530, \.530, \.848\) \* uWind \* 1\.18\) : \(uWind \* \.88\);/);
  assert.doesNotMatch(HIGH_CLOUD_GLSL, /upperWind/);

  // Zero inverted numeric smoothstep(a, b, x) where a >= b
  for (const glsl of [v2Fs, HIGH_CLOUD_V2_GLSL]) {
    for (const m of glsl.matchAll(/smoothstep\(\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*,/g)) {
      assert.ok(Number(m[1]) < Number(m[2]), `inverted smoothstep(${m[1]}, ${m[2]})`);
    }
  }
});

test('Wave T cloud shadows: preserves clear-sky early-out and deepens sunlit-vs-cloud-shadow urban contrast', () => {
  assert.match(
    CLOUD_SHADOW_GLSL,
    /if\s*\(uCloudShadowOn\s*<\s*\.5\s*\|\|\s*uSunDir\.y\s*<=\s*\.01\s*\|\|\s*uCloudShadowCover\s*<=\s*\.005\)\s*return\s*1\./,
  );
  assert.match(CLOUD_SHADOW_GLSL, /smoothstep\(\.05, \.78, occ\)/);
  assert.match(CLOUD_SHADOW_GLSL, /fair \? \.52 : heavy \? \.68 : \.58/);
  assert.match(CLOUD_SHADOW_GLSL, /clamp\(1\. - dim, \.26, 1\.\)/);
});

test('Wave T buildings & sakura: aligned 2.5D ray-box interior (Early-Z pure, NaN-safe, linear emit) and bloom-safe sakura SSS + yozakura', () => {
  assert.doesNotMatch(VOXEL_BUILDING_STEADY_FS, /\bdiscard\s*;/);
  for (const fsSrc of [VOXEL_BUILDING_STEADY_FS, VOXEL_BUILDING_FS]) {
    // Uniform-control-flow screen-space derivatives align wallT with vWall.x across all box faces & polygon windings
    assert.match(fsSrc, /vec3 dWorldX = dFdx\(vWorld\);/);
    assert.match(fsSrc, /float dWallUx = dFdx\(vWall\.x\);/);
    assert.match(fsSrc, /if\s*\(tAlign < 0\.\)\s*wallT = -wallT;/);
    // Zero-length NaN guards and 1e-4 ray-plane cutoffs (no popping at 0.02)
    assert.match(fsSrc, /max\(length\(vDelta\), 1e-4\)/);
    assert.match(fsSrc, /abs\(rvy\) > 1e-4/);
    assert.match(fsSrc, /abs\(rvx\) > 1e-4/);
    // Linear night room luminance (apply roomLum only to signedEmit, never glassCol, preventing quadratic HDR blowout)
    assert.match(fsSrc, /glassCol = mix\(dayGlass, glowCol, smoothstep\(\.05, \.40, uCity\)\);/);
    assert.match(fsSrc, /1\.06 \* roomLum \* roomBright/);
    assert.match(fsSrc, /float tBack = roomDepth \/ rvz;/);
    assert.match(fsSrc, /float tHit = min\(tBack, min\(tY, tX\)\);/);
    assert.match(fsSrc, /float trofferGlow =/);
    assert.match(fsSrc, /float entryMull =/);
  }
  const treeSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-trees.ts'), 'utf8');
  assert.match(treeSrc, /max\(length\(viewDelta\), 1e-4\)/);
  assert.match(treeSrc, /float springSss = smoothstep\(\.05, \.75, uSpring\);/);
  assert.match(treeSrc, /float sakLuma = dot\(col, vec3\(\.2126, \.7152, \.0722\)\);/);
  assert.match(treeSrc, /float yozakura = springSss \* smoothstep\(\.18, \.85, uCity\)/);
  assert.match(treeSrc, /1\. - \.68 \* uTreeFarness/);
});

test('Wave T scouting layers UI: global pin-hide rule scoped to Explore/Flight, mobile z-index/scroll, and modal mutual exclusion', () => {
  const astroSrc = fs.readFileSync(path.resolve('src/components/KyotoHero.astro'), 'utf8');
  const homeSrc = fs.readFileSync(path.resolve('src/scripts/hero/home.ts'), 'utf8');
  const labelsSrc = fs.readFileSync(path.resolve('src/scripts/hero/labels.ts'), 'utf8');

  // Astro scoped CSS must use :global(.hero-pin) + visibility: hidden and scope to Explore/Flight so Landing never strands hidden pins
  assert.match(
    astroSrc,
    /\.hero\.is-pins-hidden:is\(\.is-exploring,\s*\.is-flying\)\s*:global\(\.hero-pin\)\s*\{[^}]*opacity:\s*0\s*!important;[^}]*visibility:\s*hidden\s*!important;/,
  );
  // Mobile z-index lift when .spot-nav is display: contents and viewport-safe scroll cap on popover
  assert.match(astroSrc, /\.hero-controls:has\(\.scouting-layers-panel:not\(\[hidden\]\)\)/);
  assert.match(astroSrc, /\.scouting-layers-panel\s*\{[^}]*max-height:\s*calc\(100svh - 196px\);[^}]*overflow-y:\s*auto;/);
  // labels.ts exposes setUserHidden with inert + aria-hidden + popup close
  assert.match(labelsSrc, /setUserHidden\(hidden:\s*boolean\)/);
  assert.match(labelsSrc, /layer\.inert = userHidden;/);
  // home.ts enforces mutual exclusion on Sky / Guide / BirdFlight / Ride / Cinema + document Escape + Landing rail safety
  assert.match(homeSrc, /const railMuted = !scoutingLayersState\.rail && inScoutingMode;/);
  assert.match(homeSrc, /e\.key === 'Escape' && layersPanel && !layersPanel\.hidden/);
});

test('Wave T scouting layers: street kit setUserVisible toggles child groups without clobbering reflection group.visible', async () => {
  const env = createMockEnv();
  const hf = { height: () => 40 };
  const lines = [
    { kind: LINE.road, attr: 3, pts: new Float32Array([-3200, 1200, -2800, 1200]) },
    { kind: LINE.road, attr: 2, pts: new Float32Array([-3000, 1000, -3000, 1400]) },
  ];
  const kit = await buildJapaneseStreetKitAsync(env, hf, lines, undefined, { tier: 2 });
  kit.update(new THREE.Vector3(-3000, 80, 1200));
  const streetGroup = kit.group.getObjectByName('japanese-street-kit-street');
  const pylonGroup = kit.group.getObjectByName('japanese-street-kit-pylons');
  assert.equal(streetGroup?.visible, true);
  assert.equal(pylonGroup?.visible, true);

  // User hides Street Props & Poles layer
  kit.setUserVisible(false);
  assert.equal(kit.group.visible, true, 'root group.visible stays owned by reflection pass');
  assert.equal(streetGroup?.visible, false);
  assert.equal(pylonGroup?.visible, false);

  // Quality tier update & camera movement must respect userHidden=true!
  kit.setQualityTier(3);
  kit.update(new THREE.Vector3(-2950, 75, 1220));
  assert.equal(streetGroup?.visible, false);
  assert.equal(pylonGroup?.visible, false);

  // User re-enables layer -> immediately visible again
  kit.setUserVisible(true);
  assert.equal(streetGroup?.visible, true);
  assert.equal(pylonGroup?.visible, true);
  kit.dispose();
});

test('Wave T OSM street metadata extractor handles malformed tags, turn-only lanes, deterministic gzip, and Overpass remark errors', (t) => {
  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  const probe = spawnSync(pyCmd, ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip(`${pyCmd} unavailable in environment`);
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-t-osm-'));
  const inPath = path.join(tmpDir, 'sample.json');
  const outGz1 = path.join(tmpDir, 'street-meta-1.json.gz');
  const outGz2 = path.join(tmpDir, 'street-meta-2.json.gz');
  const remarkPath = path.join(tmpDir, 'remark-error.json');
  const script = path.resolve('tools/kyoto-data/extract_osm_street_meta.py');

  try {
    const fixture = {
      elements: [
        { type: 'node', id: 2, lat: 35.0056, lon: 135.7595 },
        { type: 'node', id: 1, lat: 35.0036, lon: 135.7595 },
        // Malformed nodes must be skipped cleanly without crashing
        { type: 'node', id: 90, lat: 999, lon: 135.7595, tags: { power: 'tower' } },
        { type: 'node', id: 91, lat: 'bad', lon: 135.7595, tags: { power: 'tower' } },
        // Valid pylons testing voltage & height edge cases
        { type: 'node', id: 5, lat: 35.0040, lon: 135.7610, tags: { power: 'tower', voltage: '154000;66000', height: '42 m' } },
        { type: 'node', id: 3, lat: 35.0042, lon: 135.7612, tags: { power: 'tower', voltage: '6,600', height: '0' } },
        { type: 'node', id: 4, lat: 35.0044, lon: 135.7614, tags: { power: 'portal', voltage: '500 V', height: '-10' } },
        { type: 'node', id: 6, lat: 35.0046, lon: 135.7616, tags: { power: 'tower', voltage: '-66000' } },
        { type: 'node', id: 7, lat: 35.0036, lon: 135.7595, tags: { highway: 'traffic_signals', name: '四条烏丸' } },
        {
          type: 'way',
          id: 100,
          nodes: [1, 2],
          tags: {
            highway: 'primary',
            name: '烏丸通',
            lanes: '4',
            'lanes:forward': '2',
            'lanes:backward': '2',
            'turn:lanes:forward': 'left;through|through;right',
            maxspeed: '50',
          },
        },
        // Way with turn:lanes:forward/backward ONLY (no `lanes` tag) must infer lanes = 3 (not 0)
        {
          type: 'way',
          id: 99,
          nodes: [1, 2],
          tags: {
            highway: 'secondary',
            'turn:lanes:forward': 'left|through',
            'turn:lanes:backward': 'through',
          },
        },
        // Way with negative lanes and whitespace-only turn:lanes must be skipped
        {
          type: 'way',
          id: 101,
          nodes: [1, 2],
          tags: {
            highway: 'residential',
            lanes: '-2',
            'turn:lanes': '   ',
          },
        },
      ],
    };
    fs.writeFileSync(inPath, JSON.stringify(fixture), 'utf8');

    const res1 = spawnSync(pyCmd, [script, '--input', inPath, '--output', outGz1], { encoding: 'utf8' });
    assert.equal(res1.status, 0, `extractor run 1 failed: ${res1.stderr}`);
    const res2 = spawnSync(pyCmd, [script, '--input', inPath, '--output', outGz2], { encoding: 'utf8' });
    assert.equal(res2.status, 0, `extractor run 2 failed: ${res2.stderr}`);

    // Deterministic gzip output (mtime=0, sorted arrays, identical bytes across runs)
    const gzBytes1 = fs.readFileSync(outGz1);
    const gzBytes2 = fs.readFileSync(outGz2);
    assert.equal(Buffer.compare(gzBytes1, gzBytes2), 0, 'gzipped output must be deterministic across runs');
    assert.equal(gzBytes1.readUInt32LE(4), 0, 'gzip mtime header must be 0');

    const out = JSON.parse(zlib.gunzipSync(gzBytes1).toString('utf8'));
    assert.equal(out.schema, 1);
    assert.equal(out.counts.roads, 2);
    assert.deepEqual(out.roads.map((r) => r.id), [99, 100]);
    assert.equal(out.roads[0].lanes, 3, 'turn-only way infers lanes from turnFwd + turnBwd');
    assert.equal(out.roads[1].lanes, 4);
    assert.deepEqual(out.roads[1].turnFwd, [1 | 4, 4 | 16]);
    assert.equal(out.roads[1].maxspeed, 50);

    // Pylons sorted by id with hardened voltage & height parsing
    assert.deepEqual(out.pylons.map((p) => p.id), [3, 4, 5, 6]);
    assert.equal(out.pylons[0].kv, 6.6, 'thousands comma 6,600 V -> 6.6 kV');
    assert.equal(out.pylons[0].h, 28, 'height=0 falls back to default 28 m');
    assert.equal(out.pylons[1].kv, 0.5, '500 V -> 0.5 kV');
    assert.equal(out.pylons[1].h, 28, 'negative height falls back to default 28 m');
    assert.equal(out.pylons[2].kv, 154);
    assert.equal(out.pylons[2].h, 42);
    assert.equal(out.pylons[3].kv, 0, 'negative voltage rejected');
    assert.equal(out.counts.gantries, 1);
    assert.equal(out.gantries[0].kind, 'signal');

    // Overpass HTTP-200 remark error must abort rather than silently writing 0 features
    fs.writeFileSync(remarkPath, JSON.stringify({ elements: [], remark: 'runtime error: Query timed out' }), 'utf8');
    const remarkRes = spawnSync(pyCmd, [script, '--input', remarkPath, '--output', path.join(tmpDir, 'never.json')], {
      encoding: 'utf8',
    });
    assert.notEqual(remarkRes.status, 0, 'Overpass remark error must fail non-zero');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
