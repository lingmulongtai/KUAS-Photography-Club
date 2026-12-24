import * as THREE from 'three';
import { releaseAttributeOnUpload } from './geometry-memory.ts';
import { SHADOW_LAYER } from './shadow.ts';

export interface TerrainTilesOptions {
  /** Coarse stride for the dedicated shadow-only terrain mesh (4 = 16x fewer tris sharing the far index, 2 = 4x fewer tris). Defaults to 4. */
  shadowStride?: 2 | 4;
}

/** Tiles share the original vertices, so culling works for both the eye and the sun without cracks. */
export function terrainTiles(
  positions: Float32Array,
  segments: number,
  material: THREE.Material,
  options?: TerrainTilesOptions,
) {
  const n = segments + 1, step = 64;
  const position = new THREE.BufferAttribute(positions, 3);
  const indices = new Uint32Array(6 * segments * segments);
  const index = new THREE.BufferAttribute(indices, 1);
  releaseAttributeOnUpload(index);

  // Shared-vertex stride=2 index buffer per tile (4x fewer tris, zero extra vertex VRAM).
  const coarseDim = Math.ceil(segments / 2);
  const useUint16 = n * n <= 65535;
  const coarseIndices = useUint16
    ? new Uint16Array(6 * coarseDim * coarseDim)
    : new Uint32Array(6 * coarseDim * coarseDim);
  const coarseIndex = new THREE.BufferAttribute(coarseIndices, 1);
  releaseAttributeOnUpload(coarseIndex);

  const mesh = new THREE.Group();
  const tiles: {
    mesh: THREE.Mesh;
    geometry: THREE.BufferGeometry;
    x0: number;
    x1: number;
    z0: number;
    z1: number;
    fullStart: number;
    fullCount: number;
    coarseStart: number;
    coarseCount: number;
  }[] = [];
  let next = 0;
  let coarseNext = 0;
  for (let z0 = 0; z0 < segments; z0 += step) for (let x0 = 0; x0 < segments; x0 += step) {
    const z1 = Math.min(z0 + step, segments), x1 = Math.min(x0 + step, segments);
    const start = next;
    for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
      const a = z * n + x, b = a + 1, c = a + n, d = c + 1;
      indices[next++] = a; indices[next++] = c; indices[next++] = b;
      indices[next++] = b; indices[next++] = c; indices[next++] = d;
    }
    const fullCount = next - start;
    const coarseStart = coarseNext;
    for (let z = z0; z < z1; z += 2) {
      const south = Math.min(z + 2, z1);
      for (let x = x0; x < x1; x += 2) {
        const east = Math.min(x + 2, x1);
        const a = z * n + x, b = z * n + east, c = south * n + x, d = south * n + east;
        coarseIndices[coarseNext++] = a; coarseIndices[coarseNext++] = c; coarseIndices[coarseNext++] = b;
        coarseIndices[coarseNext++] = b; coarseIndices[coarseNext++] = c; coarseIndices[coarseNext++] = d;
      }
    }
    const coarseCount = coarseNext - coarseStart;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', position);
    geometry.setIndex(index);
    geometry.setDrawRange(start, fullCount);
    geometry.boundingBox = new THREE.Box3();
    geometry.boundingSphere = new THREE.Sphere();
    const tileMesh = new THREE.Mesh(geometry, material);
    tiles.push({ mesh: tileMesh, geometry, x0, x1, z0, z1, fullStart: start, fullCount, coarseStart, coarseCount });
    mesh.add(tileMesh);
  }

  // Distant views share the same heights and aerial shader. A coarser stride=4 index draws the
  // whole basin in one pass once neighbouring grid samples fall below a screen pixel.
  const farGeometry = new THREE.BufferGeometry();
  const farDim = Math.ceil(segments / 4);
  const farIndices = useUint16
    ? new Uint16Array(6 * farDim * farDim)
    : new Uint32Array(6 * farDim * farDim);
  let farNext = 0;
  const stride = 4;
  for (let z = 0; z < segments; z += stride) {
    const south = Math.min(z + stride, segments);
    for (let x = 0; x < segments; x += stride) {
      const east = Math.min(x + stride, segments);
      const a = z * n + x, b = z * n + east, c = south * n + x, d = south * n + east;
      farIndices[farNext++] = a; farIndices[farNext++] = c; farIndices[farNext++] = b;
      farIndices[farNext++] = b; farIndices[farNext++] = c; farIndices[farNext++] = d;
    }
  }
  const farIndex = new THREE.BufferAttribute(farIndices, 1);
  releaseAttributeOnUpload(farIndex);
  farGeometry.setAttribute('position', position);
  farGeometry.setIndex(farIndex);
  const distant = new THREE.Mesh(farGeometry, material);
  distant.frustumCulled = false;
  distant.visible = false;
  mesh.add(distant);

  // Dedicated coarse shadow-only mesh on SHADOW_LAYER sharing the exact same vertex & index VBOs.
  const shadowGeometry = new THREE.BufferGeometry();
  shadowGeometry.setAttribute('position', position);
  shadowGeometry.setIndex(options?.shadowStride === 2 ? coarseIndex : farIndex);
  const shadowMesh = new THREE.Mesh(shadowGeometry, material);
  shadowMesh.name = 'terrain-shadow-coarse';
  shadowMesh.frustumCulled = false;
  shadowMesh.layers.set(SHADOW_LAYER);

  let distantMode = false;
  let coarseMode = false;
  let occludeX = 0;
  let occludeZ = 0;
  let occludeEffectiveRadius = 0;

  function applyTileVisibility() {
    distant.visible = distantMode;
    if (distantMode) {
      for (let i = 0; i < tiles.length; i++) tiles[i].mesh.visible = false;
      return;
    }
    const r2 = occludeEffectiveRadius > 0 ? occludeEffectiveRadius * occludeEffectiveRadius : 0;
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      if (r2 <= 0) {
        t.mesh.visible = true;
        continue;
      }
      const bb = t.geometry.boundingBox!;
      const fx = Math.max(Math.abs(bb.min.x - occludeX), Math.abs(bb.max.x - occludeX));
      const fz = Math.max(Math.abs(bb.min.z - occludeZ), Math.abs(bb.max.z - occludeZ));
      t.mesh.visible = fx * fx + fz * fz > r2;
    }
  }

  function setPositions(p: Float32Array) {
    position.array = p;
    position.needsUpdate = true;
    for (const { geometry, x0, x1, z0, z1 } of tiles) {
      let low = Infinity, high = -Infinity;
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
        const h = p[3 * (z * n + x) + 1];
        low = Math.min(low, h); high = Math.max(high, h);
      }
      // The warped lattice is monotone in x and z. The highest ridge can be inside the tile.
      const first = 3 * (z0 * n + x0), last = 3 * (z1 * n + x1);
      const bounds = geometry.boundingBox!;
      bounds.min.set(p[first], low, p[first + 2]);
      bounds.max.set(p[last], high, p[last + 2]);
      bounds.getBoundingSphere(geometry.boundingSphere!);
    }
    if (occludeEffectiveRadius > 0 && !distantMode) applyTileVisibility();
  }

  function patchBox(box: readonly [number, number, number, number], sampleHeight: (x: number, z: number, currentY: number) => number) {
    const p = position.array as Float32Array;
    const [minX, minZ, maxX, maxZ] = box;
    let touchedAny = false;
    for (const { geometry, x0, x1, z0, z1 } of tiles) {
      const first = 3 * (z0 * n + x0), last = 3 * (z1 * n + x1);
      if (p[last] < minX || p[first] > maxX || p[last + 2] < minZ || p[first + 2] > maxZ) continue;
      let tileTouched = false;
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
        const k = 3 * (z * n + x);
        const vx = p[k], vz = p[k + 2];
        if (vx < minX || vx > maxX || vz < minZ || vz > maxZ) continue;
        const nextY = sampleHeight(vx, vz, p[k + 1]);
        if (nextY !== p[k + 1]) {
          p[k + 1] = nextY;
          tileTouched = true;
        }
      }
      if (!tileTouched) continue;
      touchedAny = true;
      let low = Infinity, high = -Infinity;
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
        const h = p[3 * (z * n + x) + 1];
        if (h < low) low = h;
        if (h > high) high = h;
      }
      const bounds = geometry.boundingBox!;
      bounds.min.set(p[first], low, p[first + 2]);
      bounds.max.set(p[last], high, p[last + 2]);
      bounds.getBoundingSphere(geometry.boundingSphere!);
    }
    if (touchedAny) position.needsUpdate = true;
  }

  function setDistant(value: boolean) {
    const next = Boolean(value);
    if (next === distantMode) return;
    distantMode = next;
    applyTileVisibility();
  }

  /** Swap active tile index buffers between full-res and stride=2 without reallocating GPU buffers. */
  function setCoarseMode(coarse: boolean) {
    const next = Boolean(coarse);
    if (next === coarseMode) return;
    coarseMode = next;
    const activeIndex = next ? coarseIndex : index;
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      t.geometry.setIndex(activeIndex);
      t.geometry.setDrawRange(next ? t.coarseStart : t.fullStart, next ? t.coarseCount : t.fullCount);
    }
  }

  /**
   * Hide base terrain tiles completely inscribed inside `(camX, camZ, max(0, radius - margin))`
   * when an opaque 3D near shell covers the interior. Pass `radius <= 0` to clear occlusion.
   */
  function setInnerOccludeRadius(camX: number, camZ: number, radius: number, margin = 40) {
    const safeMargin = Number.isFinite(margin) ? Math.max(0, margin) : 40;
    const nextEff = Number.isFinite(radius) && radius > safeMargin ? radius - safeMargin : 0;
    if (nextEff === 0 && occludeEffectiveRadius === 0) return;
    if (
      nextEff > 0 &&
      occludeEffectiveRadius === nextEff &&
      Math.abs(camX - occludeX) < 1e-3 &&
      Math.abs(camZ - occludeZ) < 1e-3
    ) {
      return;
    }
    occludeX = Number.isFinite(camX) ? camX : 0;
    occludeZ = Number.isFinite(camZ) ? camZ : 0;
    occludeEffectiveRadius = nextEff;
    applyTileVisibility();
  }

  /** Toggle high-res base tile shadow casting (`false` keeps base tiles on Layer 0 only and casts via coarse `shadowMesh`). */
  function setBaseShadowCasting(enabled: boolean) {
    if (enabled) {
      for (let i = 0; i < tiles.length; i++) tiles[i].mesh.layers.enable(SHADOW_LAYER);
      distant.layers.enable(SHADOW_LAYER);
      shadowMesh.visible = false;
    } else {
      for (let i = 0; i < tiles.length; i++) tiles[i].mesh.layers.set(0);
      distant.layers.set(0);
      shadowMesh.layers.set(SHADOW_LAYER);
      shadowMesh.visible = true;
    }
  }

  function dispose() {
    for (let i = 0; i < tiles.length; i++) tiles[i].geometry.dispose();
    farGeometry.dispose();
    shadowGeometry.dispose();
  }

  setPositions(positions);
  return {
    mesh,
    position,
    shadowMesh,
    setPositions,
    patchBox,
    setDistant,
    setCoarseMode,
    isCoarseMode: () => coarseMode,
    setInnerOccludeRadius,
    setBaseShadowCasting,
    dispose,
  };
}
