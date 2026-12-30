import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { LINE } from '../src/scripts/hero/lines-data.ts';
import {
  SKYLINE_PYLON_CORRIDORS,
  STREET_SIGN_ATLAS_CELLS,
  ROAD_STENCIL_CELLS,
  buildJapaneseStreetKitAsync,
  isUndergroundedKyotoZone,
  japaneseStreetBudgetForTier,
  planJapaneseStreetKitAsync,
} from '../src/scripts/hero/japanese-street-kit.ts';
import { buildVoxelRoads, detectRoadIntersections } from '../src/scripts/hero/voxel/voxel-roads.ts';
import { VoxelLightRig } from '../src/scripts/hero/voxel/voxel-shader.ts';
import { createEnv } from '../src/scripts/hero/env.ts';

function flatHf(y = 40) {
  return { height: () => y };
}

function makeSyntheticKyotoGrid() {
  // Two districts:
  // 1) Central Shijo-Karasuma (undergrounded utility corridor, x in [-200, 200], z in [-200, 200])
  // 2) Uzumasa suburban grid (x around -3600, z around -600 — full utility poles + wires + mirrors + signs + stencils)
  const lines = [
    // Downtown Shijo (rank 4, undergrounded)
    { kind: LINE.road, attr: 4 | (0 << 4), pts: new Float32Array([-300, 0, 300, 0]) },
    { kind: LINE.road, attr: 4 | (0 << 4), pts: new Float32Array([0, -300, 0, 300]) },
    // Uzumasa / outer avenue crossroad (rank 3 x rank 3)
    { kind: LINE.road, attr: 3 | (1 << 4), pts: new Float32Array([-3900, -600, -3300, -600]) },
    { kind: LINE.road, attr: 3 | (1 << 4), pts: new Float32Array([-3600, -900, -3600, -300]) },
    // Uzumasa collector road (rank 2) + residential street (rank 1)
    { kind: LINE.road, attr: 2 | (2 << 4), pts: new Float32Array([-3850, -760, -3350, -760]) },
    { kind: LINE.road, attr: 2 | (2 << 4), pts: new Float32Array([-3740, -880, -3740, -480]) },
    { kind: LINE.road, attr: 1 | (2 << 4), pts: new Float32Array([-3820, -680, -3420, -680]) },
  ];
  return lines;
}

test('isUndergroundedKyotoZone excludes central Shijo/Karasuma/Gion while allowing Uzumasa suburbs', () => {
  assert.equal(isUndergroundedKyotoZone(0, 0), true, 'Shijo-Karasuma center must be undergrounded');
  assert.equal(isUndergroundedKyotoZone(1350, 20), true, 'Gion Hanamikoji must be undergrounded');
  assert.equal(isUndergroundedKyotoZone(10, -810), true, 'Oike-Karasuma must be undergrounded');
  assert.equal(isUndergroundedKyotoZone(-3600, -680), false, 'Uzumasa residential corridor should carry utility poles');
  assert.equal(isUndergroundedKyotoZone(-4500, 1200), false, 'Katsura suburbs should carry utility poles');
});

test('japaneseStreetBudgetForTier scales monotonically and disables completely at Tier 0', () => {
  const t0 = japaneseStreetBudgetForTier(0);
  assert.equal(t0.cullRadius, 0);
  assert.equal(t0.maxPoles, 0);
  assert.equal(t0.maxPylons, 0);

  const t1 = japaneseStreetBudgetForTier(1);
  const t2 = japaneseStreetBudgetForTier(2);
  const t3 = japaneseStreetBudgetForTier(3);
  const t4 = japaneseStreetBudgetForTier(4);
  assert.ok(t1.cullRadius > 0 && t1.cullRadius < t2.cullRadius && t2.cullRadius < t3.cullRadius && t3.cullRadius < t4.cullRadius);
  assert.ok(t1.maxPoles < t2.maxPoles && t2.maxPoles < t3.maxPoles && t3.maxPoles < t4.maxPoles);
  assert.ok(t1.maxSigns < t4.maxSigns && t1.maxStencils < t4.maxStencils);
});

test('planJapaneseStreetKitAsync places poles+wires only outside undergrounded zones and generates signs, mirrors, guardrails, stencils, and skyline pylons', async () => {
  const hf = flatHf(42);
  const lines = makeSyntheticKyotoGrid();
  const plan = await planJapaneseStreetKitAsync(hf, lines, undefined, { tier: 4 });

  assert.ok(plan.poles.length >= 8, `expected suburban utility poles, got ${plan.poles.length}`);
  assert.ok(plan.wireSpans.length >= 4, `expected catenary wire spans, got ${plan.wireSpans.length}`);
  assert.ok(plan.mirrors.length >= 1, `expected convex mirrors, got ${plan.mirrors.length}`);
  assert.ok(plan.guardrails.length >= 4, `expected guardrails, got ${plan.guardrails.length}`);
  assert.ok(plan.signs.length >= 4, `expected blue gantry & regulatory signs, got ${plan.signs.length}`);
  assert.ok(plan.stencils.length >= 4, `expected painted road stencils, got ${plan.stencils.length}`);
  assert.ok(plan.pylons.length >= SKYLINE_PYLON_CORRIDORS.length * 3, `expected skyline pylons, got ${plan.pylons.length}`);
  assert.ok(plan.pylonWireSpans.length >= SKYLINE_PYLON_CORRIDORS.length * 2, `expected skyline conductors, got ${plan.pylonWireSpans.length}`);

  // Zero utility poles inside Kyoto undergrounded zones
  for (const pole of plan.poles) {
    assert.equal(isUndergroundedKyotoZone(pole.x, pole.z), false, `pole leaked into undergrounded zone at (${pole.x}, ${pole.z})`);
    assert.ok(Number.isFinite(pole.y) && Math.abs(pole.y - 42) < 1e-3);
  }

  // Catenary spans have positive realistic sag and finite coordinates
  for (const sp of plan.wireSpans) {
    assert.ok(sp.sag > 0.1 && sp.sag <= 0.6, `unexpected street wire sag ${sp.sag}`);
    assert.ok(Number.isFinite(sp.ax) && Number.isFinite(sp.bz));
  }

  // Guardrails use heritage bronze (style 1) in central Shijo and classic white (style 0) in outer Uzumasa
  assert.ok(plan.guardrails.some((g) => g.style === 1), 'expected heritage bronze guard-pipes near central Shijo');
  assert.ok(plan.guardrails.some((g) => g.style === 0), 'expected classic white W-beam guardrails in outer Uzumasa');

  // Blue gantry signs present on wide avenues and regulatory stop/40 signs on rank 2 roads
  assert.ok(plan.signs.some((s) => s.kind === 'gantry'), 'expected overhead blue gantry signs');
  assert.ok(plan.signs.some((s) => s.kind === 'stop' || s.kind === 'speed40'), 'expected stop/40 regulatory signs');
});

test('buildJapaneseStreetKitAsync builds headless meshes, scales counts by tier, hides street layer > 260m AGL, and disposes cleanly', async () => {
  const env = createEnv();
  const hf = flatHf(40);
  const lines = makeSyntheticKyotoGrid();
  const kit = await buildJapaneseStreetKitAsync(env, hf, lines, undefined, { tier: 4 });

  assert.equal(kit.group.name, 'japanese-street-kit');
  assert.ok(kit.counts.poles > 0 && kit.counts.signs > 0 && kit.counts.stencils > 0 && kit.counts.pylons > 0);
  assert.equal(STREET_SIGN_ATLAS_CELLS.length, 8);
  assert.equal(ROAD_STENCIL_CELLS.length, 8);

  const streetGroup = kit.group.getObjectByName('japanese-street-kit-street');
  const pylonGroup = kit.group.getObjectByName('japanese-street-kit-pylons');
  assert.ok(streetGroup && pylonGroup);

  // Low street-level camera keeps street kit visible
  kit.update(new THREE.Vector3(-3600, 46, -600));
  assert.equal(streetGroup.visible, true);
  assert.equal(pylonGroup.visible, true);

  // High-altitude flight (> 260 m AGL) hides fine street kit while keeping skyline pylons visible
  kit.update(new THREE.Vector3(-3600, 380, -600));
  assert.equal(streetGroup.visible, false);
  assert.equal(pylonGroup.visible, true);

  // Descent below 230 m AGL restores street kit
  kit.update(new THREE.Vector3(-3600, 120, -600));
  assert.equal(streetGroup.visible, true);

  // Tier 0 hides child groups without clobbering root group.visible (owned by reflection pass)
  kit.setQualityTier(0);
  assert.equal(streetGroup.visible, false);
  assert.equal(pylonGroup.visible, false);
  assert.equal(kit.group.visible, true);
  kit.setQualityTier(2);
  assert.equal(streetGroup.visible, true);
  assert.equal(pylonGroup.visible, true);

  // Out-of-basin flight hides Kyoto street kit cleanly
  kit.update(new THREE.Vector3(25000, 120, 25000));
  assert.equal(streetGroup.visible, false);
  assert.equal(pylonGroup.visible, false);
  kit.update(new THREE.Vector3(-3600, 60, -600));
  assert.equal(streetGroup.visible, true);
  assert.equal(pylonGroup.visible, true);

  kit.dispose();
  assert.equal(kit.group.visible, false);
});

test('voxel-roads Wave Q emits right-turn guide dashes, zebra medians, and crossing diamonds on major crossroads', () => {
  const env = createEnv();
  const rig = new VoxelLightRig();
  const hf = flatHf(40);
  const lines = [
    { kind: LINE.road, attr: 4 | (0 << 4), pts: new Float32Array([-220, 0, 220, 0]) },
    { kind: LINE.road, attr: 4 | (0 << 4), pts: new Float32Array([0, -220, 0, 220]) },
  ];
  const junctions = detectRoadIntersections(lines, hf);
  assert.equal(junctions.length, 1);
  assert.equal(junctions[0].arms.length, 4);

  const roads = buildVoxelRoads(env, rig, hf, lines, undefined, { tier: 4, maxBuildsPerFrame: Infinity });
  roads.update(new THREE.Vector3(0, 50, 0));
  assert.ok(roads.activeTriangleCount > 1200, `expected rich road markings triangle count, got ${roads.activeTriangleCount}`);
  roads.dispose();
});
