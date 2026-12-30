import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

test('Wave T clouds: v2 convective boiling uses wrapped phase, flat LCL base, decoupled cross-wind cirrus, and zero inverted smoothstep', () => {
  const v2Fs = fs.readFileSync(path.resolve('src/scripts/hero/clouds-v2-shader.ts'), 'utf8');
  // Strictly wrapped convective boiling phase (no secular uTime blowup)
  assert.match(v2Fs, /float boilPhase = mod\(uTime \* \.0085, 64\.0\);/);
  assert.match(v2Fs, /boilPhase \* \.065/);
  // Decoupled 32° cross-wind upper cirrus jet stream in HIGH_CLOUD_V2_GLSL ONLY (legacy HIGH_CLOUD_GLSL stays frozen)
  assert.match(HIGH_CLOUD_V2_GLSL, /vec2 upperWind = cirrus \? \(mat2\(\.848, -\.530, \.530, \.848\) \* uWind \* 2\.35\)/);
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

test('Wave T buildings & sakura: analytic 2.5D ray-box interior mapping (Early-Z pure) and backlit + yozakura sakura glow', () => {
  assert.doesNotMatch(VOXEL_BUILDING_STEADY_FS, /\bdiscard\s*;/);
  for (const fsSrc of [VOXEL_BUILDING_STEADY_FS, VOXEL_BUILDING_FS]) {
    assert.match(fsSrc, /float tBack = roomDepth \/ rvz;/);
    assert.match(fsSrc, /float tHit = min\(tBack, min\(tY, tX\)\);/);
    assert.match(fsSrc, /float trofferGlow =/);
    assert.match(fsSrc, /float entryMull =/);
  }
  const treeSrc = fs.readFileSync(path.resolve('src/scripts/hero/voxel/voxel-trees.ts'), 'utf8');
  assert.match(treeSrc, /float springSss = smoothstep\(\.05, \.75, uSpring\);/);
  assert.match(treeSrc, /float yozakura = springSss \* smoothstep\(\.18, \.85, uCity\)/);
  assert.match(treeSrc, /float back = backDot \* backDot \* backDot;/);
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

test('Wave T OSM street metadata extractor produces schema-v1 lanes, turn-lane bitmasks, and high-voltage pylons', (t) => {
  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  const probe = spawnSync(pyCmd, ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip(`${pyCmd} unavailable in environment`);
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-t-osm-'));
  const inPath = path.join(tmpDir, 'sample.json');
  const outPath = path.join(tmpDir, 'street-meta.json');
  try {
    const fixture = {
      elements: [
        { type: 'node', id: 1, lat: 35.0036, lon: 135.7595 },
        { type: 'node', id: 2, lat: 35.0056, lon: 135.7595 },
        { type: 'node', id: 3, lat: 35.0040, lon: 135.7610, tags: { power: 'tower', voltage: '154000;66000', height: '42 m' } },
        { type: 'node', id: 4, lat: 35.0036, lon: 135.7595, tags: { highway: 'traffic_signals', name: '四条烏丸' } },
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
      ],
    };
    fs.writeFileSync(inPath, JSON.stringify(fixture), 'utf8');
    const script = path.resolve('tools/kyoto-data/extract_osm_street_meta.py');
    const res = spawnSync(pyCmd, [script, '--input', inPath, '--output', outPath], { encoding: 'utf8' });
    assert.equal(res.status, 0, `extractor failed: ${res.stderr}`);
    const out = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(out.schema, 1);
    assert.equal(out.counts.roads, 1);
    assert.equal(out.counts.pylons, 1);
    assert.equal(out.counts.gantries, 1);
    assert.equal(out.roads[0].lanes, 4);
    assert.deepEqual(out.roads[0].turnFwd, [1 | 4, 4 | 16]);
    assert.equal(out.roads[0].maxspeed, 50);
    assert.equal(out.pylons[0].kv, 154);
    assert.equal(out.pylons[0].h, 42);
    assert.equal(out.gantries[0].kind, 'signal');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
