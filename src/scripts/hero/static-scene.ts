import * as THREE from 'three';

const _projScreen = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _sphere = new THREE.Sphere();
const _box = new THREE.Box3();

/**
 * Compute world matrices once for a static object or group and disable automatic
 * per-frame local/world matrix recomputation across its subtree.
 * Nodes with `userData.dynamicTransform === true` are left auto-updating.
 */
export function freezeStaticObject<T extends THREE.Object3D>(root: T): T {
  root.updateMatrixWorld(true);
  root.traverse((obj) => {
    if (obj.userData?.dynamicTransform) return;
    obj.matrixAutoUpdate = false;
    obj.matrixWorldAutoUpdate = false;
  });
  return root;
}

/**
 * Update world matrices only for top-level scene children that are still dynamic
 * (`matrixWorldAutoUpdate === true`), skipping frozen static groups in O(1).
 */
export function updateDynamicSceneMatrices(scene: THREE.Scene): void {
  const children = scene.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.visible && child.matrixWorldAutoUpdate) {
      child.updateMatrixWorld();
    }
  }
}

/**
 * Compute an approximate world-space bounding box for a static subtree using existing
 * geometry bounding spheres/boxes so geometries whose CPU buffers were released on upload
 * never trigger empty attribute reads.
 */
export function computeStaticBounds(root: THREE.Object3D): THREE.Box3 | null {
  const out = new THREE.Box3();
  let found = false;
  let hasUncullable = false;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    const geo = mesh.geometry;
    if (!geo) return;
    if (mesh.frustumCulled === false) {
      // Uncullable child meshes (e.g. wide horizon water or instanced cars) should not be group-culled
      // unless an explicit caller-supplied Box3 is passed to register().
      hasUncullable = true;
      return;
    }
    if (geo.boundingSphere) {
      _sphere.copy(geo.boundingSphere).applyMatrix4(mesh.matrixWorld);
      _sphere.getBoundingBox(_box);
      out.union(_box);
      found = true;
    } else if (geo.boundingBox) {
      _box.copy(geo.boundingBox).applyMatrix4(mesh.matrixWorld);
      out.union(_box);
      found = true;
    } else {
      hasUncullable = true;
    }
  });
  return found && !hasUncullable && !out.isEmpty() ? out : null;
}

export interface StaticGroupCuller {
  register(group: THREE.Object3D, bounds?: THREE.Box3): boolean;
  unregister(group: THREE.Object3D): void;
  withFrustumCulling<T>(camera: THREE.Camera, draw: () => T): T;
  readonly size: number;
}

/**
 * Hierarchical frustum culler for large static groups. Temporarily hides off-frustum
 * static groups for the duration of a single draw call and restores their logical
 * visibility in `finally`, avoiding per-child frustum tests inside Three.js projectObject().
 */
export function createStaticGroupCuller(): StaticGroupCuller {
  const entries = new Map<THREE.Object3D, THREE.Box3>();
  const hidden: THREE.Object3D[] = [];

  return {
    get size() {
      return entries.size;
    },
    register(group: THREE.Object3D, bounds?: THREE.Box3): boolean {
      const box = bounds ? bounds.clone() : computeStaticBounds(group);
      if (!box || box.isEmpty()) return false;
      entries.set(group, box);
      return true;
    },
    unregister(group: THREE.Object3D): void {
      entries.delete(group);
    },
    withFrustumCulling<T>(camera: THREE.Camera, draw: () => T): T {
      if (entries.size === 0) return draw();
      camera.updateMatrixWorld();
      _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      _frustum.setFromProjectionMatrix(_projScreen);
      hidden.length = 0;
      for (const [group, box] of entries) {
        if (!group.visible) continue;
        if (!_frustum.intersectsBox(box)) {
          group.visible = false;
          hidden.push(group);
        }
      }
      try {
        return draw();
      } finally {
        for (let i = 0; i < hidden.length; i++) {
          hidden[i].visible = true;
        }
        hidden.length = 0;
      }
    },
  };
}
