import * as THREE from 'three';
import { releaseAttributeOnUpload } from './geometry-memory.ts';

/** Tiles share the original vertices, so culling works for both the eye and the sun without cracks. */
export function terrainTiles(positions: Float32Array, segments: number, material: THREE.Material) {
  const n = segments + 1, step = 64;
  const position = new THREE.BufferAttribute(positions, 3);
  const indices = new Uint32Array(6 * segments * segments);
  const index = new THREE.BufferAttribute(indices, 1);
  releaseAttributeOnUpload(index);
  const mesh = new THREE.Group();
  const tiles: { geometry: THREE.BufferGeometry; x0: number; x1: number; z0: number; z1: number }[] = [];
  let next = 0;
  for (let z0 = 0; z0 < segments; z0 += step) for (let x0 = 0; x0 < segments; x0 += step) {
    const z1 = Math.min(z0 + step, segments), x1 = Math.min(x0 + step, segments);
    const start = next;
    for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
      const a = z * n + x, b = a + 1, c = a + n, d = c + 1;
      indices[next++] = a; indices[next++] = c; indices[next++] = b;
      indices[next++] = b; indices[next++] = c; indices[next++] = d;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', position);
    geometry.setIndex(index);
    geometry.setDrawRange(start, next - start);
    geometry.boundingBox = new THREE.Box3();
    geometry.boundingSphere = new THREE.Sphere();
    tiles.push({ geometry, x0, x1, z0, z1 });
    mesh.add(new THREE.Mesh(geometry, material));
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
  // Distant views share the same heights and aerial shader. A coarser index draws the
  // whole basin in one pass once neighbouring grid samples fall below a screen pixel.
  const farGeometry=new THREE.BufferGeometry(),farIndices:number[]=[];
  const stride=4;
  for(let z=0;z<segments;z+=stride)for(let x=0;x<segments;x+=stride){
    const east=Math.min(x+stride,segments),south=Math.min(z+stride,segments);
    const a=z*n+x,b=z*n+east,c=south*n+x,d=south*n+east;
    farIndices.push(a,c,b,b,c,d);
  }
  farGeometry.setAttribute('position',position);
  farGeometry.setIndex(farIndices);
  releaseAttributeOnUpload(farGeometry.index);
  const distant=new THREE.Mesh(farGeometry,material);
  distant.frustumCulled=false;
  const near=mesh.children.slice();
  distant.visible=false;
  mesh.add(distant);
  setPositions(positions);
  return { mesh, position, setPositions, patchBox, setDistant(value:boolean){
    if(value===distant.visible)return;
    distant.visible=value;
    for(const tile of near)tile.visible=!value;
  }};
}
