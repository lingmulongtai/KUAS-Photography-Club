import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  computeStaticBounds,
  createStaticGroupCuller,
  freezeStaticObject,
  updateDynamicSceneMatrices,
} from '../src/scripts/hero/static-scene.ts';

test('freezeStaticObject computes world matrices once and disables auto-updates except dynamic nodes', () => {
  const group = new THREE.Group();
  group.position.set(100, 20, -50);
  const child = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), new THREE.MeshBasicMaterial());
  child.position.set(5, 0, 0);
  const dynamicChild = new THREE.Group();
  dynamicChild.userData.dynamicTransform = true;
  group.add(child, dynamicChild);

  freezeStaticObject(group);

  assert.equal(group.matrixAutoUpdate, false);
  assert.equal(group.matrixWorldAutoUpdate, false);
  assert.equal(child.matrixAutoUpdate, false);
  assert.equal(child.matrixWorldAutoUpdate, false);
  assert.equal(child.matrixWorld.elements[12], 105, 'world matrix reflects parent + child translation');
  assert.equal(dynamicChild.matrixAutoUpdate, true, 'dynamic nodes stay auto-updating');
  assert.equal(dynamicChild.matrixWorldAutoUpdate, true);
});

test('updateDynamicSceneMatrices updates dynamic children and skips frozen static groups', () => {
  const scene = new THREE.Scene();
  scene.matrixWorldAutoUpdate = false;

  const staticGroup = new THREE.Group();
  const staticMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial());
  staticGroup.add(staticMesh);
  freezeStaticObject(staticGroup);

  let staticUpdates = 0;
  staticGroup.updateMatrixWorld = () => { staticUpdates++; };

  const dynamicObj = new THREE.Group();
  dynamicObj.position.set(10, 20, 30);
  scene.add(staticGroup, dynamicObj);

  updateDynamicSceneMatrices(scene);
  assert.equal(staticUpdates, 0, 'frozen static group is skipped in O(1)');
  assert.equal(dynamicObj.matrixWorld.elements[12], 10);
  assert.equal(dynamicObj.matrixWorld.elements[13], 20);
  assert.equal(dynamicObj.matrixWorld.elements[14], 30);

  dynamicObj.position.set(42, 0, -8);
  updateDynamicSceneMatrices(scene);
  assert.equal(dynamicObj.matrixWorld.elements[12], 42);
  assert.equal(dynamicObj.matrixWorld.elements[14], -8);
});

test('createStaticGroupCuller hides off-frustum static groups only during draw and restores logical visibility', () => {
  const camera = new THREE.PerspectiveCamera(45, 1, 1, 5000);
  camera.position.set(0, 100, 0);
  camera.lookAt(0, 100, -1000);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);

  const inFront = new THREE.Group();
  const frontMesh = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20), new THREE.MeshBasicMaterial());
  frontMesh.position.set(0, 100, -500);
  frontMesh.geometry.computeBoundingSphere();
  inFront.add(frontMesh);
  freezeStaticObject(inFront);

  const behind = new THREE.Group();
  const behindMesh = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20), new THREE.MeshBasicMaterial());
  behindMesh.position.set(0, 100, 500);
  behindMesh.geometry.computeBoundingSphere();
  behind.add(behindMesh);
  freezeStaticObject(behind);

  const logicallyHidden = new THREE.Group();
  logicallyHidden.visible = false;

  const culler = createStaticGroupCuller();
  assert.equal(culler.register(inFront), true);
  assert.equal(culler.register(behind), true);
  assert.equal(
    culler.register(logicallyHidden, new THREE.Box3(new THREE.Vector3(-10, 90, 490), new THREE.Vector3(10, 110, 510))),
    true,
  );
  assert.equal(culler.size, 3);

  let seenFront = false;
  let seenBehind = true;
  let seenHidden = true;
  culler.withFrustumCulling(camera, () => {
    seenFront = inFront.visible;
    seenBehind = behind.visible;
    seenHidden = logicallyHidden.visible;
  });

  assert.equal(seenFront, true, 'in-frustum static group stays visible during draw');
  assert.equal(seenBehind, false, 'off-frustum static group is hidden before projectObject traversal');
  assert.equal(seenHidden, false, 'already hidden group stays hidden');
  assert.equal(behind.visible, true, 'off-frustum group logical visibility is restored after draw');
  assert.equal(logicallyHidden.visible, false, 'logically hidden group is never flipped visible');

  // Also verify computeStaticBounds works even when CPU position array is released (0 length) as long as boundingSphere exists.
  const releasedGeo = new THREE.BufferGeometry();
  releasedGeo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(0), 3));
  releasedGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(100, 0, -200), 50);
  const releasedMesh = new THREE.Mesh(releasedGeo, new THREE.MeshBasicMaterial());
  freezeStaticObject(releasedMesh);
  const bounds = computeStaticBounds(releasedMesh);
  assert.ok(bounds && bounds.min.x === 50 && bounds.max.x === 150);
});
