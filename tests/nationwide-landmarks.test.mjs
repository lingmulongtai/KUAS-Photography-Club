import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createEnv } from '../src/scripts/hero/env.ts';
import {
  NATIONWIDE_LANDMARK_SPECS,
  buildNationwideLandmarkGeometry,
  createNationwideLandmarks,
  isNearNationwideLandmark,
} from '../src/scripts/hero/nationwide-landmarks.ts';

function getSpec(id) {
  const spec = NATIONWIDE_LANDMARK_SPECS.find((s) => s.id === id);
  assert.ok(spec, `missing spec for ${id}`);
  return spec;
}

test('all 10 nationwide voxel landmarks build cleanly with orthogonal normals, exact heights, and light triangle counts', () => {
  assert.equal(NATIONWIDE_LANDMARK_SPECS.length, 10, 'expected exactly 10 nationwide landmarks');

  const expectedIds = [
    'tokyo-skytree',
    'tokyo-tower',
    'rainbow-bridge',
    'yokohama-landmark',
    'nagoya-castle',
    'sapporo-tv-tower',
    'sendai-trust-tower',
    'itsukushima-torii',
    'fukuoka-tower',
    'shuri-castle',
  ];
  assert.deepEqual(
    NATIONWIDE_LANDMARK_SPECS.map((s) => s.id),
    expectedIds,
  );

  for (const spec of NATIONWIDE_LANDMARK_SPECS) {
    const geo = buildNationwideLandmarkGeometry(spec.id);
    assert.ok(geo instanceof THREE.BufferGeometry, `${spec.id}: expected BufferGeometry`);

    const pos = geo.getAttribute('position');
    const nrm = geo.getAttribute('normal');
    const col = geo.getAttribute('color');
    const aCol = geo.getAttribute('aColor');
    const aVox = geo.getAttribute('aVoxel');

    assert.ok(pos && pos.count > 0, `${spec.id}: non-empty position attribute`);
    assert.ok(nrm && nrm.count === pos.count, `${spec.id}: matching normal attribute`);
    assert.ok(col && col.count === pos.count, `${spec.id}: matching color attribute`);
    assert.ok(aCol && aCol.count === pos.count, `${spec.id}: matching aColor attribute`);
    assert.ok(aVox && aVox.count === pos.count, `${spec.id}: matching aVoxel attribute`);

    // Zero NaNs / non-finite values in position, normal, color, aVoxel
    for (let i = 0; i < pos.array.length; i++) {
      assert.ok(Number.isFinite(pos.array[i]), `${spec.id}: finite position[${i}]`);
    }
    for (let i = 0; i < col.array.length; i++) {
      assert.ok(Number.isFinite(col.array[i]), `${spec.id}: finite color[${i}]`);
    }
    for (let i = 0; i < aVox.array.length; i++) {
      assert.ok(Number.isFinite(aVox.array[i]), `${spec.id}: finite aVoxel[${i}]`);
    }

    // Strict orthogonal cardinal normals: |nx| + |ny| + |nz| === 1 and max(|nx|, |ny|, |nz|) === 1
    for (let i = 0; i < nrm.array.length; i += 3) {
      const nx = nrm.array[i];
      const ny = nrm.array[i + 1];
      const nz = nrm.array[i + 2];
      assert.ok(
        Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz),
        `${spec.id}: finite normal at vertex ${i / 3}`,
      );
      const ax = Math.abs(nx);
      const ay = Math.abs(ny);
      const az = Math.abs(nz);
      const l1 = ax + ay + az;
      const linf = Math.max(ax, ay, az);
      assert.ok(
        Math.abs(l1 - 1) <= 1e-4 && Math.abs(linf - 1) <= 1e-4,
        `${spec.id}: non-orthogonal normal (${nx}, ${ny}, ${nz}) at vertex ${i / 3}`,
      );
    }

    // Bounding-box top height matches spec.heightM within +-10% and includes below-zero skirt
    geo.computeBoundingBox();
    assert.ok(geo.boundingBox, `${spec.id}: boundingBox computed`);
    const topY = geo.boundingBox.max.y;
    const minY = geo.boundingBox.min.y;
    const relErr = Math.abs(topY - spec.heightM) / spec.heightM;
    assert.ok(
      relErr <= 0.1,
      `${spec.id}: topY=${topY.toFixed(2)} m deviates ${(relErr * 100).toFixed(1)}% from spec.heightM=${spec.heightM} m`,
    );
    assert.ok(
      minY <= -3.0,
      `${spec.id}: expected below-zero foundation/water skirt <= -3 m, got minY=${minY.toFixed(2)} m`,
    );

    // Lightweight triangle count (<= 16000 tris)
    const idx = geo.getIndex();
    const tris = idx ? idx.count / 3 : pos.count / 3;
    assert.ok(tris > 0 && tris <= 16_000, `${spec.id}: expected 0 < tris <= 16000, got ${tris}`);

    geo.dispose();
  }
});

test('isNearNationwideLandmark detects exclusion zones accurately and stays false in Kyoto', () => {
  const skytree = getSpec('tokyo-skytree');
  const torii = getSpec('itsukushima-torii');
  const shuri = getSpec('shuri-castle');

  assert.equal(isNearNationwideLandmark(skytree.wx, skytree.wz), true);
  assert.equal(isNearNationwideLandmark(skytree.wx + skytree.exclusionRadiusM - 1, skytree.wz), true);
  assert.equal(isNearNationwideLandmark(skytree.wx + skytree.exclusionRadiusM + 5, skytree.wz), false);

  assert.equal(isNearNationwideLandmark(torii.wx, torii.wz), true);
  assert.equal(isNearNationwideLandmark(shuri.wx, shuri.wz), true);

  // Kyoto origin (Shijo-Karasuma) & surrounding Kyoto/Osaka area must never trigger
  assert.equal(isNearNationwideLandmark(0, 0), false);
  assert.equal(isNearNationwideLandmark(-3755, -700), false);
  assert.equal(isNearNationwideLandmark(-22000, 38000), false);
});

test('createNationwideLandmarks lazy-mounts within 48 km, holds 16 km hysteresis to 64 km, re-seats DEM Y, and disposes cleanly', () => {
  const env = createEnv();
  const ctrl = createNationwideLandmarks(env);
  assert.ok(ctrl.group instanceof THREE.Group);

  const skytree = getSpec('tokyo-skytree');
  const tower = getSpec('tokyo-tower');
  const bridge = getSpec('rainbow-bridge');
  const yokohama = getSpec('yokohama-landmark');
  const shuri = getSpec('shuri-castle');

  let groundElev = 12.0;
  const groundAt = () => groundElev;
  const identityOrigin = { ox: 0, oz: 0, sx: 1, sy: 1 };

  // 1. In Kyoto (0, 0): 0 landmarks mounted
  ctrl.update(0, 0, identityOrigin, groundAt);
  assert.deepEqual(ctrl.getMountedIds(), []);
  assert.equal(ctrl.group.children.length, 0);

  // 2. Fly to Tokyo Tower area: mounts Skytree, Tokyo Tower, Rainbow Bridge, and Yokohama Landmark (all <= 48 km)
  const tokyoOrigin = { ox: tower.wx, oz: tower.wz, sx: 0.992, sy: 1.0 };
  ctrl.update(tower.wx, tower.wz, tokyoOrigin, groundAt);
  const mountedInTokyo = new Set(ctrl.getMountedIds());
  assert.ok(mountedInTokyo.has('tokyo-skytree'), 'Tokyo Skytree mounted near Tokyo');
  assert.ok(mountedInTokyo.has('tokyo-tower'), 'Tokyo Tower mounted near Tokyo');
  assert.ok(mountedInTokyo.has('rainbow-bridge'), 'Rainbow Bridge mounted near Tokyo');
  assert.ok(mountedInTokyo.has('yokohama-landmark'), 'Yokohama Landmark mounted within 48 km of Tokyo');
  assert.equal(mountedInTokyo.has('shuri-castle'), false, 'Shuri Castle stays unmounted in Tokyo');
  assert.equal(ctrl.group.children.length, mountedInTokyo.size);

  // Verify true-metric world positioning & waterLevel Y handling
  const towerMesh = ctrl.group.children.find((m) => m.name === 'nationwide-landmark-tokyo-tower');
  const skytreeMesh = ctrl.group.children.find((m) => m.name === 'nationwide-landmark-tokyo-skytree');
  const bridgeMesh = ctrl.group.children.find((m) => m.name === 'nationwide-landmark-rainbow-bridge');
  assert.ok(towerMesh instanceof THREE.Mesh && skytreeMesh instanceof THREE.Mesh && bridgeMesh instanceof THREE.Mesh);
  assert.equal(towerMesh.position.x, 0);
  assert.equal(towerMesh.position.z, 0);
  assert.equal(towerMesh.position.y, 12.0);
  assert.ok(Math.abs(skytreeMesh.position.x - (skytree.wx - tokyoOrigin.ox) * tokyoOrigin.sx) < 1e-3);
  assert.ok(Math.abs(skytreeMesh.position.z - (skytree.wz - tokyoOrigin.oz) * tokyoOrigin.sy) < 1e-3);
  assert.equal(bridgeMesh.position.y, 0, 'waterLevel landmark stays pinned at sea level y = 0');
  assert.equal(bridge.waterLevel, true);

  // 3. Higher-res DEM arrives: small shift (<= 0.5 m) ignored; larger shift (> 0.5 m) re-seats land landmarks only
  groundElev = 12.3;
  ctrl.update(tower.wx, tower.wz, tokyoOrigin, groundAt);
  assert.equal(towerMesh.position.y, 12.0, 'sub-0.5 m jitter does not churn Y');

  groundElev = 18.5;
  ctrl.update(tower.wx, tower.wz, tokyoOrigin, groundAt);
  assert.equal(towerMesh.position.y, 18.5, 'DEM shift > 0.5 m re-seats land landmark');
  assert.equal(bridgeMesh.position.y, 0, 'waterLevel landmark remains at y = 0 after DEM shift');

  // 4. Hysteresis check: move 55 km north of Skytree (between 48 km mount and 64 km unmount)
  // Skytree stays mounted (55 km <= 64 km), while Yokohama (~83 km away) unmounts!
  const hystOrigin = { ox: skytree.wx, oz: skytree.wz - 55_000, sx: 1, sy: 1 };
  ctrl.update(skytree.wx, skytree.wz - 55_000, hystOrigin, groundAt);
  const mountedInHyst = new Set(ctrl.getMountedIds());
  assert.ok(mountedInHyst.has('tokyo-skytree'), 'Skytree stays mounted at 55 km (within 64 km hysteresis)');
  assert.equal(mountedInHyst.has('yokohama-landmark'), false, 'Yokohama unmounted beyond 64 km');

  // 5. Return to Kyoto (0, 0): all Tokyo landmarks dispose and group empties cleanly
  ctrl.update(0, 0, identityOrigin, groundAt);
  assert.deepEqual(ctrl.getMountedIds(), []);
  assert.equal(ctrl.group.children.length, 0);

  // 6. Visit Okinawa (Shuri Castle), then dispose() controller
  ctrl.update(shuri.wx, shuri.wz, { ox: shuri.wx, oz: shuri.wz, sx: 1.09, sy: 1 }, () => 122);
  assert.deepEqual(ctrl.getMountedIds(), ['shuri-castle']);
  const shuriMesh = ctrl.group.children[0];
  assert.equal(shuriMesh.position.y, 122);

  ctrl.dispose();
  assert.deepEqual(ctrl.getMountedIds(), []);
  assert.equal(ctrl.group.children.length, 0);

  // Safe no-op after dispose
  ctrl.update(tower.wx, tower.wz, tokyoOrigin, groundAt);
  assert.deepEqual(ctrl.getMountedIds(), []);
});

test('signature nationwide landmark geometry features (open arches, bridge span, night glow & aviation beacons)', () => {
  // Itsukushima Floating Torii: central sea archway stays completely open
  const toriiGeo = buildNationwideLandmarkGeometry('itsukushima-torii');
  const toriiMesh = new THREE.Mesh(toriiGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const toriiRay = new THREE.Raycaster(new THREE.Vector3(0, 5, -10), new THREE.Vector3(0, 0, 1), 0, 20);
  assert.equal(toriiRay.intersectObject(toriiMesh).length, 0, 'Itsukushima Torii archway must stay open');
  toriiGeo.dispose();
  toriiMesh.material.dispose();

  // Rainbow Bridge: full ~798 m span with open shipping clearance beneath central deck
  const bridgeGeo = buildNationwideLandmarkGeometry('rainbow-bridge');
  bridgeGeo.computeBoundingBox();
  const bridgeSpanX = bridgeGeo.boundingBox.max.x - bridgeGeo.boundingBox.min.x;
  assert.ok(bridgeSpanX >= 790 && bridgeSpanX <= 820, `Rainbow Bridge span expected ~798 m, got ${bridgeSpanX}`);
  const bridgeMesh = new THREE.Mesh(bridgeGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const shipRay = new THREE.Raycaster(new THREE.Vector3(0, 25, -30), new THREE.Vector3(0, 0, 1), 0, 60);
  assert.equal(shipRay.intersectObject(bridgeMesh).length, 0, 'Rainbow Bridge central shipping channel must stay open');
  bridgeGeo.dispose();
  bridgeMesh.material.dispose();

  // Tall towers & suspension pylons carry both night illumination and always-lit aviation warning beacons
  const beaconIds = [
    'tokyo-skytree',
    'tokyo-tower',
    'rainbow-bridge',
    'yokohama-landmark',
    'sapporo-tv-tower',
    'sendai-trust-tower',
    'fukuoka-tower',
  ];
  for (const id of beaconIds) {
    const geo = buildNationwideLandmarkGeometry(id);
    const aVox = geo.getAttribute('aVoxel').array;
    let nightVerts = 0;
    let beaconVerts = 0;
    for (let i = 3; i < aVox.length; i += 4) {
      if (aVox[i] > 0.5) nightVerts++;
      if (aVox[i] < -2.0) beaconVerts++;
    }
    assert.ok(nightVerts > 0, `${id}: expected night-modulated illumination`);
    assert.ok(beaconVerts >= 4, `${id}: expected always-lit red aviation beacons`);
    geo.dispose();
  }
});
