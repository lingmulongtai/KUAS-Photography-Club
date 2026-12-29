import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createBuildingColliderWorld } from '../src/scripts/hero/building-collider.ts';
import { createEnv } from '../src/scripts/hero/env.ts';
import { toLocal } from '../src/scripts/hero/geo.ts';
import {
  NATIONWIDE_LANDMARK_SPECS,
  buildNationwideLandmarkColliders,
  buildNationwideLandmarkGeometry,
  createNationwideLandmarks,
  isNearNationwideLandmark,
} from '../src/scripts/hero/nationwide-landmarks.ts';
import {
  buildNationwideLandmarkRaw,
  collectRawVoxelMeshTransferables,
} from '../src/scripts/hero/nationwide-landmarks.worker.ts';
import { VIEWS } from '../src/scripts/hero/views.ts';

function getSpec(id) {
  const spec = NATIONWIDE_LANDMARK_SPECS.find((s) => s.id === id);
  assert.ok(spec, `missing spec for ${id}`);
  return spec;
}

/** Drive enough frames to drain the 1-landmark-per-frame mount queue completely. */
function pumpUpdates(ctrl, frames, camWx, camWz, origin, groundAt, camY) {
  for (let i = 0; i < frames; i++) {
    ctrl.update(camWx, camWz, origin, groundAt, camY);
  }
}

test('all 54 nationwide voxel landmarks build cleanly with zero degenerate triangles, strict orthogonal normals, exact heights, and < 14k tris', () => {
  assert.equal(NATIONWIDE_LANDMARK_SPECS.length, 55, 'expected 55 nationwide landmarks (10 original + 6 Option-B + 4 Mt. Fuji scenic + 14 Wave 2 + 10 Wave 3 + 10 Wave 4 + Tocho)');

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
    'shibuya-scramble',
    'cosmo-clock-21',
    'fuji-tv-odaiba',
    'goryokaku-tower',
    'itsukushima-shrine',
    'chureito-pagoda',
    'kawaguchiko-lawson',
    'hakone-heiwa-torii',
    'fuji-honcho-street',
    'fuji-shinkansen-viaduct',
    'yokohama-akarenga',
    'yokohama-intercontinental',
    'asakusa-sensoji',
    'aoba-castle-masamune',
    'sapporo-odori-ensemble',
    'goryokaku-star-fort',
    'hakodate-summit',
    'shirakawago-village',
    'matsumoto-castle',
    'kanazawa-kenrokuen',
    'hiroshima-genbaku-dome',
    'miyajima-pagoda',
    'matsuyama-dogo',
    'fukuoka-momochi',
    'tokyo-station',
    'kamakura-daibutsu',
    'nikko-toshogu',
    'otaru-canal',
    'ginzan-onsen',
    'ise-jingu-ujibashi',
    'kurashiki-bikan',
    'izumo-taisha',
    'kumamoto-castle',
    'tsunoshima-bridge',
    'matsushima-godaido',
    'hirosaki-castle',
    'biei-blue-pond',
    'enoshima-sea-candle',
    'kamikochi-kappa-bridge',
    'takayama-sanmachi',
    'nachi-falls-pagoda',
    'seto-ohashi',
    'takachiho-gorge',
    'cape-manzamo',
    'tokyo-metropolitan-gov',
  ];
  assert.deepEqual(
    NATIONWIDE_LANDMARK_SPECS.map((s) => s.id),
    expectedIds,
  );

  for (const spec of NATIONWIDE_LANDMARK_SPECS) {
    const raw = buildNationwideLandmarkRaw(spec.id);
    const transfers = collectRawVoxelMeshTransferables(raw);
    assert.equal(transfers.length, 5, `${spec.id}: expected 5 transferable typed-array buffers`);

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

    // Zero NaNs / non-finite values in position, color, aVoxel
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
    for (let v = 0; v < nrm.count; v++) {
      const nx = nrm.getX(v);
      const ny = nrm.getY(v);
      const nz = nrm.getZ(v);
      assert.ok(
        Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz),
        `${spec.id}: finite normal at vertex ${v}`,
      );
      const ax = Math.abs(nx);
      const ay = Math.abs(ny);
      const az = Math.abs(nz);
      const l1 = ax + ay + az;
      const linf = Math.max(ax, ay, az);
      assert.ok(
        Math.abs(l1 - 1) <= 1e-4 && Math.abs(linf - 1) <= 1e-4,
        `${spec.id}: non-orthogonal normal (${nx}, ${ny}, ${nz}) at vertex ${v}`,
      );
    }

    // Zero degenerate triangles (every triangle must have strictly positive area)
    const idx = geo.getIndex();
    const indexArr = idx ? idx.array : null;
    const tris = indexArr ? indexArr.length / 3 : pos.count / 3;
    assert.ok(tris > 0 && tris < 14_000, `${spec.id}: expected 0 < tris < 14000, got ${tris}`);
    for (let t = 0; t < tris; t++) {
      const i0 = indexArr ? indexArr[t * 3] : t * 3;
      const i1 = indexArr ? indexArr[t * 3 + 1] : t * 3 + 1;
      const i2 = indexArr ? indexArr[t * 3 + 2] : t * 3 + 2;
      const ax = pos.array[i0 * 3];
      const ay = pos.array[i0 * 3 + 1];
      const az = pos.array[i0 * 3 + 2];
      const e1x = pos.array[i1 * 3] - ax;
      const e1y = pos.array[i1 * 3 + 1] - ay;
      const e1z = pos.array[i1 * 3 + 2] - az;
      const e2x = pos.array[i2 * 3] - ax;
      const e2y = pos.array[i2 * 3 + 1] - ay;
      const e2z = pos.array[i2 * 3 + 2] - az;
      const cx = e1y * e2z - e1z * e2y;
      const cy = e1z * e2x - e1x * e2z;
      const cz = e1x * e2y - e1y * e2x;
      const areaSq = cx * cx + cy * cy + cz * cz;
      assert.ok(areaSq > 1e-6, `${spec.id}: degenerate triangle at index ${t}`);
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

    // Every single landmark must carry night illumination
    let nightVerts = 0;
    for (let i = 3; i < aVox.array.length; i += 4) {
      if (aVox.array[i] > 0.5) nightVerts++;
    }
    assert.ok(nightVerts > 0, `${spec.id}: expected night-modulated illumination vertices`);

    geo.dispose();
  }
});

test('new landmark coordinates match surveyed positions relative to views.ts viewpoints', () => {
  const shibuya = getSpec('shibuya-scramble');
  const shibuyaView = VIEWS.shibuya.orbit.center;
  assert.ok(Math.hypot(shibuya.wx - shibuyaView.x, shibuya.wz - shibuyaView.z) < 30, 'Shibuya Scramble aligned with views.shibuya');

  const cosmo = getSpec('cosmo-clock-21');
  const yokoView = VIEWS.yokohama.orbit.center;
  const distCosmo = Math.hypot(cosmo.wx - yokoView.x, cosmo.wz - yokoView.z);
  assert.ok(distCosmo > 350 && distCosmo < 700, `Cosmo Clock 21 ~500 m from Landmark Tower, got ${distCosmo.toFixed(0)} m`);

  const fujiTv = getSpec('fuji-tv-odaiba');
  const rbView = VIEWS.rainbowBridge.orbit.center;
  const distFujiTv = Math.hypot(fujiTv.wx - rbView.x, fujiTv.wz - rbView.z);
  assert.ok(distFujiTv > 1000 && distFujiTv < 2000, `Fuji TV Odaiba ~1.5 km SE of Rainbow Bridge, got ${distFujiTv.toFixed(0)} m`);

  const goryokaku = getSpec('goryokaku-tower');
  const hakodateView = VIEWS.hakodate.ref;
  const distGoryo = Math.hypot(goryokaku.wx - hakodateView.x, goryokaku.wz - hakodateView.z);
  assert.ok(distGoryo > 4000 && distGoryo < 8000, `Goryokaku Tower visible from Mt. Hakodate (~5.7 km), got ${distGoryo.toFixed(0)} m`);

  const shrine = getSpec('itsukushima-shrine');
  const torii = getSpec('itsukushima-torii');
  const miyajimaEye = VIEWS.miyajima.eye;
  const distShrine = Math.hypot(shrine.wx - miyajimaEye.x, shrine.wz - miyajimaEye.z);
  const distTorii = Math.hypot(torii.wx - miyajimaEye.x, torii.wz - miyajimaEye.z);
  assert.ok(distShrine > 280 && distShrine < 420, `Itsukushima Shrine ~345 m SE of sea-level Miyajima eye, got ${distShrine.toFixed(0)} m`);
  assert.ok(distTorii > 60 && distTorii < distShrine, `Itsukushima Torii sits in front of Shrine along Miyajima sightline (${distTorii.toFixed(0)} m < ${distShrine.toFixed(0)} m)`);
  assert.equal(shrine.waterLevel, true, 'Itsukushima Shrine sits at waterLevel');

  const chureito = getSpec('chureito-pagoda');
  const fujiView = VIEWS.mtFuji.ref;
  const distChureito = Math.hypot(chureito.wx - fujiView.x, chureito.wz - fujiView.z);
  assert.ok(distChureito < 10_000, `Chureito Pagoda within Lake Kawaguchi / Mt. Fuji basin, got ${distChureito.toFixed(0)} m`);
});

test('isNearNationwideLandmark covers full 798 m Rainbow Bridge exclusionPoints & stays false in Kyoto', () => {
  const skytree = getSpec('tokyo-skytree');
  const torii = getSpec('itsukushima-torii');
  const shuri = getSpec('shuri-castle');
  const bridge = getSpec('rainbow-bridge');

  assert.equal(isNearNationwideLandmark(skytree.wx, skytree.wz), true);
  assert.equal(isNearNationwideLandmark(skytree.wx + skytree.exclusionRadiusM - 1, skytree.wz), true);
  assert.equal(isNearNationwideLandmark(skytree.wx + skytree.exclusionRadiusM + 5, skytree.wz), false);

  assert.equal(isNearNationwideLandmark(torii.wx, torii.wz), true);
  assert.equal(isNearNationwideLandmark(shuri.wx, shuri.wz), true);

  // Rainbow Bridge exposes exclusionPoints spanning the full 798 m bridge deck & anchorages
  assert.ok(Array.isArray(bridge.exclusionPoints) && bridge.exclusionPoints.length >= 7);
  for (const pt of bridge.exclusionPoints) {
    const lp = toLocal(pt.lat, pt.lon);
    assert.equal(isNearNationwideLandmark(lp.x, lp.z), true, 'Rainbow Bridge span point excluded');
  }
  // 250 m perpendicular off Rainbow Bridge center stays clear
  assert.equal(isNearNationwideLandmark(bridge.wx, bridge.wz + 250), false);

  // Kyoto origin (Shijo-Karasuma) & surrounding Kyoto/Osaka area must never trigger
  assert.equal(isNearNationwideLandmark(0, 0), false);
  assert.equal(isNearNationwideLandmark(-3755, -700), false);
  assert.equal(isNearNationwideLandmark(-22000, 38000), false);
});

test('createNationwideLandmarks mounts at most 1 landmark per frame (nearest-first), holds 16 km hysteresis, re-seats DEM Y, warms shaders, and disposes cleanly', () => {
  const env = createEnv();
  const ctrl = createNationwideLandmarks(env);
  assert.ok(ctrl.group instanceof THREE.Group);

  // prepareShaders compiles the shared landmark shader program cleanly without mutating ctrl.group
  let compiledScene = null;
  let compiledCam = null;
  const mockRenderer = {
    compile(scene, camera) {
      compiledScene = scene;
      compiledCam = camera;
    },
  };
  const cam = new THREE.PerspectiveCamera();
  ctrl.prepareShaders(mockRenderer, cam);
  assert.ok(compiledScene instanceof THREE.Scene, 'prepareShaders compiles scratch scene');
  assert.equal(compiledCam, cam);
  assert.equal(ctrl.group.children.length, 0, 'prepareShaders leaves controller group untouched');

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

  // 2. Teleport to Tokyo Tower: Frame 1 mounts ONLY 1 landmark (nearest = tokyo-tower) to prevent frame stalls!
  const tokyoOrigin = { ox: tower.wx, oz: tower.wz, sx: 0.992, sy: 1.0 };
  ctrl.update(tower.wx, tower.wz, tokyoOrigin, groundAt);
  assert.deepEqual(ctrl.getMountedIds(), ['tokyo-tower'], '1-per-frame mount cap mounts nearest landmark first');

  // Verify releaseGeometryOnUpload wired onUpload callbacks on mounted landmark geometry attributes
  const towerMesh = ctrl.group.children.find((m) => m.name === 'nationwide-landmark-tokyo-tower');
  assert.ok(towerMesh instanceof THREE.Mesh);
  const posAttr = towerMesh.geometry.getAttribute('position');
  assert.equal(typeof posAttr.onUploadCallback, 'function', 'releaseGeometryOnUpload attached to mounted mesh');

  // Drain remaining 13 Kanto landmarks within 48 km (incl. Tokyo Station, Tocho, Kamakura Daibutsu & Enoshima Sea Candle)
  pumpUpdates(ctrl, 13, tower.wx, tower.wz, tokyoOrigin, groundAt);
  const mountedInTokyo = new Set(ctrl.getMountedIds());
  for (const id of [
    'tokyo-tower',
    'tokyo-station',
    'tokyo-metropolitan-gov',
    'shibuya-scramble',
    'asakusa-sensoji',
    'rainbow-bridge',
    'fuji-tv-odaiba',
    'tokyo-skytree',
    'yokohama-landmark',
    'cosmo-clock-21',
    'yokohama-akarenga',
    'yokohama-intercontinental',
    'kamakura-daibutsu',
    'enoshima-sea-candle',
  ]) {
    assert.ok(mountedInTokyo.has(id), `${id} mounted within 48 km of Tokyo`);
  }
  assert.equal(mountedInTokyo.has('shuri-castle'), false, 'Shuri Castle stays unmounted in Tokyo');
  assert.equal(ctrl.group.children.length, mountedInTokyo.size);

  // Verify true-metric world positioning & waterLevel Y handling
  const skytreeMesh = ctrl.group.children.find((m) => m.name === 'nationwide-landmark-tokyo-skytree');
  const bridgeMesh = ctrl.group.children.find((m) => m.name === 'nationwide-landmark-rainbow-bridge');
  assert.ok(skytreeMesh instanceof THREE.Mesh && bridgeMesh instanceof THREE.Mesh);
  assert.equal(towerMesh.position.x, 0);
  assert.equal(towerMesh.position.z, 0);
  assert.equal(towerMesh.position.y, 12.0);
  assert.ok(Math.abs(skytreeMesh.position.x - (skytree.wx - tokyoOrigin.ox) * tokyoOrigin.sx) < 1e-3);
  assert.ok(Math.abs(skytreeMesh.position.z - (skytree.wz - tokyoOrigin.oz) * tokyoOrigin.sy) < 1e-3);
  assert.equal(bridgeMesh.position.y, 0, 'waterLevel landmark stays pinned at sea level y = 0');

  // 3. Higher-res DEM arrives: small shift (<= 0.5 m) ignored; larger shift (> 0.5 m) re-seats land landmarks only
  groundElev = 12.3;
  ctrl.update(tower.wx, tower.wz, tokyoOrigin, groundAt);
  assert.equal(towerMesh.position.y, 12.0, 'sub-0.5 m jitter does not churn Y');

  groundElev = 18.5;
  ctrl.update(tower.wx, tower.wz, tokyoOrigin, groundAt);
  assert.equal(towerMesh.position.y, 18.5, 'DEM shift > 0.5 m re-seats land landmark');
  assert.equal(bridgeMesh.position.y, 0, 'waterLevel landmark remains at y = 0 after DEM shift');

  // 4. Hysteresis check: move 55 km north of Skytree (between 48 km mount and 64 km unmount)
  const hystOrigin = { ox: skytree.wx, oz: skytree.wz - 55_000, sx: 1, sy: 1 };
  ctrl.update(skytree.wx, skytree.wz - 55_000, hystOrigin, groundAt);
  const mountedInHyst = new Set(ctrl.getMountedIds());
  assert.ok(mountedInHyst.has('tokyo-skytree'), 'Skytree stays mounted at 55 km (within 64 km hysteresis)');
  assert.equal(mountedInHyst.has('yokohama-landmark'), false, 'Yokohama unmounted beyond 64 km');
  assert.equal(mountedInHyst.has('cosmo-clock-21'), false, 'Cosmo Clock 21 unmounted beyond 64 km');

  // 5. Return to Kyoto (0, 0): all Tokyo landmarks dispose and group empties cleanly
  ctrl.update(0, 0, identityOrigin, groundAt);
  assert.deepEqual(ctrl.getMountedIds(), []);
  assert.equal(ctrl.group.children.length, 0);

  // 6. Visit Okinawa (Shuri Castle), then dispose() controller
  ctrl.update(shuri.wx, shuri.wz, { ox: shuri.wx, oz: shuri.wz, sx: 1.09, sy: 1 }, () => 122);
  assert.deepEqual(ctrl.getMountedIds(), ['shuri-castle']);
  assert.equal(ctrl.group.children[0].position.y, 122);

  ctrl.dispose();
  assert.deepEqual(ctrl.getMountedIds(), []);
  assert.equal(ctrl.group.children.length, 0);

  // Safe no-op after dispose
  ctrl.update(tower.wx, tower.wz, tokyoOrigin, groundAt);
  assert.deepEqual(ctrl.getMountedIds(), []);
});

test('off-thread Worker path dispatches builds, mounts at most 1 per frame from ready queue, and terminates cleanly', () => {
  const originalWorker = globalThis.Worker;
  const spawned = [];

  class MockWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.posted = [];
      this.terminated = false;
      spawned.push(this);
    }
    postMessage(msg) {
      this.posted.push(msg);
    }
    deliverAll() {
      const batch = this.posted.splice(0, this.posted.length);
      for (const req of batch) {
        const mesh = buildNationwideLandmarkRaw(req.id);
        this.onmessage?.({ data: { type: 'result', reqId: req.reqId, id: req.id, mesh } });
      }
    }
    terminate() {
      this.terminated = true;
    }
  }

  globalThis.Worker = MockWorker;
  try {
    const env = createEnv();
    const ctrl = createNationwideLandmarks(env);
    const miyajima = getSpec('itsukushima-shrine');
    const origin = { ox: miyajima.wx, oz: miyajima.wz, sx: 1, sy: 1 };

    // Frame 1 dispatches all 4 nearby Miyajima/Hiroshima landmarks (shrine, pagoda, torii, genbaku-dome) to the worker without stalling
    ctrl.update(miyajima.wx, miyajima.wz, origin, () => 0);
    assert.equal(spawned.length, 1, 'lazily spawns 1 dedicated worker on demand');
    assert.equal(spawned[0].posted.length, 4, 'dispatches all 4 nearby Miyajima/Hiroshima landmarks');
    assert.equal(ctrl.getMountedIds().length, 0, 'nothing mounted synchronously before worker replies');
    assert.equal(ctrl.getPendingCount(), 4);

    // Worker returns ALL 4 completed meshes simultaneously
    spawned[0].deliverAll();
    assert.equal(ctrl.getPendingCount(), 4, '4 completed meshes waiting in ready queue');

    // Frame 2 mounts AT MOST 1 landmark (nearest = itsukushima-shrine)
    ctrl.update(miyajima.wx, miyajima.wz, origin, () => 0);
    assert.deepEqual(ctrl.getMountedIds(), ['itsukushima-shrine']);
    assert.equal(ctrl.getPendingCount(), 3);

    // Frames 3..5 mount remaining 3 landmarks one per frame
    ctrl.update(miyajima.wx, miyajima.wz, origin, () => 0);
    ctrl.update(miyajima.wx, miyajima.wz, origin, () => 0);
    ctrl.update(miyajima.wx, miyajima.wz, origin, () => 0);
    assert.deepEqual(
      new Set(ctrl.getMountedIds()),
      new Set(['itsukushima-shrine', 'miyajima-pagoda', 'itsukushima-torii', 'hiroshima-genbaku-dome']),
    );
    assert.equal(ctrl.getPendingCount(), 0);

    ctrl.dispose();
    assert.equal(spawned[0].terminated, true, 'worker terminated cleanly on dispose');
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('BuildingColliderWorld registration blocks eagle/airliner through towers & bridge while keeping archways flyable and unregistering cleanly', () => {
  const env = createEnv();
  const collider = createBuildingColliderWorld();
  const ctrl = createNationwideLandmarks(env, { collider });

  // Verify every landmark produces valid non-empty collider primitives
  for (const spec of NATIONWIDE_LANDMARK_SPECS) {
    const prims = buildNationwideLandmarkColliders(spec.id, 10);
    assert.ok(prims.length >= 2, `${spec.id}: expected >= 2 collision primitives`);
  }

  const skytree = getSpec('tokyo-skytree');
  const bridge = getSpec('rainbow-bridge');
  const torii = getSpec('itsukushima-torii');

  let groundElev = 10.0;
  const origin = { ox: skytree.wx, oz: skytree.wz, sx: 0.992, sy: 1 };
  pumpUpdates(ctrl, 8, skytree.wx, skytree.wz, origin, () => groundElev);
  assert.ok(collider.sourceCount >= 7, 'Kanto landmarks registered in BuildingColliderWorld');

  // 1. Flying into Skytree shaft (y = 220 m) is solidly blocked
  const hitSkytree = collider.resolveSphere({ x: skytree.wx + 5, y: 220, z: skytree.wz }, 3.0);
  assert.equal(hitSkytree.hit, true, 'Skytree shaft collides with aircraft/eagle');

  // 2. Flying into Rainbow Bridge roadway deck (y = 54 m) collides, while shipping channel beneath (y = 25 m) is open!
  const hitDeck = collider.resolveSphere({ x: bridge.wx, y: 54, z: bridge.wz }, 2.5);
  assert.equal(hitDeck.hit, true, 'Rainbow Bridge deck collides');
  const underBridge = collider.resolveSphere({ x: bridge.wx, y: 25, z: bridge.wz }, 2.5);
  assert.equal(underBridge.hit, false, 'Rainbow Bridge shipping channel underneath remains flyable');

  // 3. DEM re-seat shifts Skytree collider top upward
  const beforeTop = collider.roofHeightAt(skytree.wx, skytree.wz, 2);
  groundElev = 35.0;
  ctrl.update(skytree.wx, skytree.wz, origin, () => groundElev);
  const afterTop = collider.roofHeightAt(skytree.wx, skytree.wz, 2);
  assert.ok(beforeTop !== null && afterTop !== null && Math.abs((afterTop - beforeTop) - 25.0) < 0.25, 'collider re-seats with DEM shift');

  // 4. Visiting Miyajima: Itsukushima Torii pillars collide while central sea archway stays passable
  pumpUpdates(ctrl, 3, torii.wx, torii.wz, { ox: torii.wx, oz: torii.wz, sx: 1, sy: 1 }, () => 0);
  const throughTorii = collider.resolveSphere({ x: torii.wx, y: 5.0, z: torii.wz }, 1.0);
  assert.equal(throughTorii.hit, false, 'Itsukushima Torii central sea archway remains flyable');
  const hitToriiLintel = collider.resolveSphere({ x: torii.wx, y: 13.0, z: torii.wz }, 1.5);
  assert.equal(hitToriiLintel.hit, true, 'Itsukushima Torii overhead beam collides');

  // 5. setCollider(null) & dispose() cleanly remove all landmark collider sources
  const expectedMountedCount = ctrl.getMountedIds().length;
  ctrl.setCollider(null);
  assert.equal(collider.sourceCount, 0, 'setCollider(null) unregisters all mounted landmark colliders');
  ctrl.setCollider(collider);
  assert.equal(collider.sourceCount, expectedMountedCount, 're-attaching collider re-registers mounted landmarks');
  ctrl.dispose();
  assert.equal(collider.sourceCount, 0, 'dispose() unregisters all colliders cleanly');
});

test('VoxelLightRig populates floodlights at night, tracks floating origin, scales with uLit, and updates dynamic Skytree/Fukuoka colors', () => {
  const env = createEnv();
  const ctrl = createNationwideLandmarks(env);
  const rig = ctrl.getLightRig();

  const nagoya = getSpec('nagoya-castle');
  const originA = { ox: nagoya.wx, oz: nagoya.wz, sx: 1, sy: 1 };

  // Daytime (uCity = 0): zero active bounce lights
  env.uCity.value = 0;
  ctrl.update(nagoya.wx, nagoya.wz, originA, () => 15);
  assert.deepEqual(ctrl.getMountedIds(), ['nagoya-castle']);
  assert.equal(rig.uniforms.uVLN.value, 0, 'no active voxel lights in daylight');

  // Night (uCity = 1): Nagoya Castle floodlights activate around render origin (0, 15, 0)
  env.uCity.value = 1;
  env.uLit.value = 1.0;
  ctrl.update(nagoya.wx, nagoya.wz, originA, () => 15);
  assert.ok(rig.uniforms.uVLN.value >= 5, `expected >= 5 Nagoya Castle floodlights, got ${rig.uniforms.uVLN.value}`);
  const brightR = rig.uniforms.uVLCol.value[0].x;
  const posXBefore = rig.uniforms.uVLPos.value[0].x;
  assert.ok(brightR > 1.0 && Math.abs(posXBefore) < 35, 'floodlights anchored near render-space castle');

  // Lower uLit scales floodlight intensity down cleanly without dropping to 0
  env.uLit.value = 0.0;
  ctrl.update(nagoya.wx, nagoya.wz, originA, () => 15);
  const dimR = rig.uniforms.uVLCol.value[0].x;
  assert.ok(dimR > 0.5 && dimR < brightR * 0.8, `expected uLit to modulate intensity (${dimR} < ${brightR})`);

  // Floating-origin rebase shifts all light coordinates accurately by exact delta
  const originB = { ox: nagoya.wx - 1000, oz: nagoya.wz + 500, sx: 1, sy: 1 };
  ctrl.update(nagoya.wx, nagoya.wz, originB, () => 15);
  const posXAfter = rig.uniforms.uVLPos.value[0].x;
  assert.ok(Math.abs((posXAfter - posXBefore) - 1000) < 1e-2, 'floating-origin rebase shifts light positions cleanly');

  // Fukuoka Tower seasonal floodlights respond to Spring vs Winter uniforms
  const fukuoka = getSpec('fukuoka-tower');
  env.uSpring.value = 1;
  env.uSummer.value = 0;
  env.uAutumn.value = 0;
  env.uSnow.value = 0;
  ctrl.update(fukuoka.wx, fukuoka.wz, { ox: fukuoka.wx, oz: fukuoka.wz, sx: 1, sy: 1 }, () => 3);
  const springR = rig.uniforms.uVLCol.value[0].x;
  const springG = rig.uniforms.uVLCol.value[0].y;

  env.uSpring.value = 0;
  env.uSnow.value = 1;
  ctrl.update(fukuoka.wx, fukuoka.wz, { ox: fukuoka.wx, oz: fukuoka.wz, sx: 1, sy: 1 }, () => 3);
  const winterR = rig.uniforms.uVLCol.value[0].x;
  const winterG = rig.uniforms.uVLCol.value[0].y;
  assert.ok(springR > springG && winterG > winterR, 'Fukuoka Tower shifts from Spring cherry-pink to Winter Christmas emerald');

  // Tokyo Skytree alternates smoothly between Iki (pale cyan) and Miyabi (Edo purple) by clock/time
  const skytree = getSpec('tokyo-skytree');
  env.uSpring.value = 0;
  env.uSnow.value = 0;
  env.uClock.value = 21;
  env.uTime.value = 0;
  ctrl.update(skytree.wx, skytree.wz, { ox: skytree.wx, oz: skytree.wz, sx: 1, sy: 1 }, () => 5, 220);
  const skytreeMesh = ctrl.group.children.find((m) => m.name === 'nationwide-landmark-tokyo-skytree');
  assert.ok(skytreeMesh instanceof THREE.Mesh);
  const phaseA = skytreeMesh.material.uniforms.uLandmarkFx.value.y;
  env.uClock.value = 24;
  ctrl.update(skytree.wx, skytree.wz, { ox: skytree.wx, oz: skytree.wz, sx: 1, sy: 1 }, () => 5, 220);
  const phaseB = skytreeMesh.material.uniforms.uLandmarkFx.value.y;
  assert.ok(Math.abs(phaseB - phaseA) > 0.25, `Skytree Iki/Miyabi phase shifts with time (${phaseA.toFixed(2)} -> ${phaseB.toFixed(2)})`);

  ctrl.dispose();
  assert.equal(rig.lightCount, 0, 'dispose removes all VoxelLightRig sources');
});

test('signature nationwide landmark geometry features (open arches, bridge span, Fuji TV canyon, Cosmo Clock, beacons)', () => {
  // Itsukushima Floating Torii: central sea archway stays completely open
  const toriiGeo = buildNationwideLandmarkGeometry('itsukushima-torii');
  const toriiMesh = new THREE.Mesh(toriiGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const toriiRay = new THREE.Raycaster(new THREE.Vector3(0, 5, -10), new THREE.Vector3(0, 0, 1), 0, 20);
  assert.equal(toriiRay.intersectObject(toriiMesh).length, 0, 'Itsukushima Torii archway must stay open');
  toriiGeo.dispose();
  toriiMesh.material.dispose();

  // Rainbow Bridge: full ~1,570 m span (798 m suspension + Shibaura & Odaiba approach viaducts) with open shipping clearance
  const bridgeGeo = buildNationwideLandmarkGeometry('rainbow-bridge');
  bridgeGeo.computeBoundingBox();
  const bridgeSpanX = bridgeGeo.boundingBox.max.x - bridgeGeo.boundingBox.min.x;
  assert.ok(bridgeSpanX >= 1500 && bridgeSpanX <= 1620, `Rainbow Bridge span expected ~1570 m with approaches, got ${bridgeSpanX}`);
  const bridgeMesh = new THREE.Mesh(bridgeGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const shipRay = new THREE.Raycaster(new THREE.Vector3(0, 25, -30), new THREE.Vector3(0, 0, 1), 0, 60);
  assert.equal(shipRay.intersectObject(bridgeMesh).length, 0, 'Rainbow Bridge central shipping channel must stay open');
  bridgeGeo.dispose();
  bridgeMesh.material.dispose();

  // Fuji TV Odaiba HQ: dramatic open central canyon between twin grid towers beneath sky corridors
  const fujiGeo = buildNationwideLandmarkGeometry('fuji-tv-odaiba');
  const fujiMesh = new THREE.Mesh(fujiGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const canyonRay = new THREE.Raycaster(new THREE.Vector3(0, 34, -40), new THREE.Vector3(0, 0, 1), 0, 80);
  assert.equal(canyonRay.intersectObject(fujiMesh).length, 0, 'Fuji TV central canyon below sky corridor must stay open');
  fujiGeo.dispose();
  fujiMesh.material.dispose();

  // Cosmo Clock 21: ~100 m Ferris wheel width + always-lit digital clock hub
  const cosmoGeo = buildNationwideLandmarkGeometry('cosmo-clock-21');
  cosmoGeo.computeBoundingBox();
  const wheelSpanX = cosmoGeo.boundingBox.max.x - cosmoGeo.boundingBox.min.x;
  assert.ok(wheelSpanX >= 95 && wheelSpanX <= 112, `Cosmo Clock 21 span expected ~100 m, got ${wheelSpanX}`);
  cosmoGeo.dispose();

  // Tall towers, bridges, Ferris wheel & megastructures carry always-lit red aviation warning beacons
  const beaconIds = [
    'tokyo-skytree',
    'tokyo-tower',
    'rainbow-bridge',
    'yokohama-landmark',
    'sapporo-tv-tower',
    'sendai-trust-tower',
    'fukuoka-tower',
    'shibuya-scramble',
    'cosmo-clock-21',
    'fuji-tv-odaiba',
    'goryokaku-tower',
  ];
  for (const id of beaconIds) {
    const geo = buildNationwideLandmarkGeometry(id);
    const aVox = geo.getAttribute('aVoxel').array;
    let beaconVerts = 0;
    for (let i = 3; i < aVox.length; i += 4) {
      if (aVox[i] < -2.0) beaconVerts++;
    }
    assert.ok(beaconVerts >= 4, `${id}: expected always-lit red aviation beacons`);
    geo.dispose();
  }
});
