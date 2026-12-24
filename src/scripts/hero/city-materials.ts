import * as THREE from 'three';

/**
 * Street furniture on facades is built on approach. Link every material with the roofs
 * before rendering the first close-up, without allocating any of the detail geometry.
 */
export function prepareCityMaterials(
  materials: readonly THREE.Material[],
  prepare: (mesh: THREE.Object3D) => Promise<unknown>,
): Promise<unknown> {
  if (!materials.length) return Promise.resolve();
  const layout = new THREE.BufferGeometry();
  layout.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
  layout.setAttribute('normal', new THREE.Float32BufferAttribute([], 3));
  // Three.js compileAsync ignores materials in an array unless geometry.groups references them.
  // Wrap one lightweight proxy mesh per material in a Group so every program actually precompiles.
  const group = new THREE.Group();
  for (const material of materials) {
    group.add(new THREE.Mesh(layout, material));
  }
  return prepare(group).finally(() => layout.dispose());
}
