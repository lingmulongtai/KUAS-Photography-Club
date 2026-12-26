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
  // Wrap one lightweight proxy mesh per material in a Group (using InstancedMesh when the shader
  // expects instancing so USE_INSTANCING compiles during warmup rather than stalling mid-flight).
  const group = new THREE.Group();
  const instancedProxies: THREE.InstancedMesh[] = [];
  for (const material of materials) {
    const vs = (material as THREE.ShaderMaterial).vertexShader ?? '';
    const needsInstancing = vs.includes('instanceMatrix') || vs.includes('USE_INSTANCING');
    if (needsInstancing) {
      const proxy = new THREE.InstancedMesh(layout, material, 1);
      instancedProxies.push(proxy);
      group.add(proxy);
    } else {
      group.add(new THREE.Mesh(layout, material));
    }
  }
  return prepare(group).finally(() => {
    for (const proxy of instancedProxies) proxy.dispose();
    layout.dispose();
  });
}
