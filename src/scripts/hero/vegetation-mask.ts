import type { BoxBuilding, PolyBuilding } from './buildings-data';

/** Spatial footprint lookup using flat typed arrays (zero per-building closures). */
function* buildMask(boxes: BoxBuilding[], polys: PolyBuilding[]) {
  const cells = new Map<number, number[]>();
  const cellKey = (cx: number, cz: number) => cx * 65536 + cz;
  const add = (x0: number, z0: number, x1: number, z1: number, entry: number) => {
    const cx0 = Math.floor(x0 / 128), cx1 = Math.floor(x1 / 128);
    const cz0 = Math.floor(z0 / 128), cz1 = Math.floor(z1 / 128);
    for (let x = cx0; x <= cx1; x++) {
      for (let z = cz0; z <= cz1; z++) {
        const key = cellKey(x, z);
        let list = cells.get(key);
        if (!list) { list = []; cells.set(key, list); }
        list.push(entry);
      }
    }
  };
  const nb = boxes.length;
  const boxData = new Float32Array(nb * 6);
  let count = 0;
  for (let i = 0; i < nb; i++) {
    if (++count % 512 === 0) yield;
    const b = boxes[i];
    const c = Math.cos(b.angle), s = Math.sin(b.angle);
    const hw = b.w * 0.5 + 5, hd = b.d * 0.5 + 5;
    const o = i * 6;
    boxData[o] = b.x;
    boxData[o + 1] = b.z;
    boxData[o + 2] = c;
    boxData[o + 3] = s;
    boxData[o + 4] = hw;
    boxData[o + 5] = hd;
    const radius = Math.hypot(b.w, b.d) * 0.5 + 6;
    add(b.x - radius, b.z - radius, b.x + radius, b.z + radius, i);
  }
  const np = polys.length;
  const polyRings: Float32Array[] = new Array(np);
  const polyBounds = new Float32Array(np * 4);
  for (let i = 0; i < np; i++) {
    if (++count % 256 === 0) yield;
    const ring = polys[i].ring;
    polyRings[i] = ring;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < ring.length; k += 2) {
      const rx = ring[k], rz = ring[k + 1];
      if (rx < x0) x0 = rx;
      if (rx > x1) x1 = rx;
      if (rz < z0) z0 = rz;
      if (rz > z1) z1 = rz;
    }
    const o = i * 4;
    polyBounds[o] = x0 - 5;
    polyBounds[o + 1] = z0 - 5;
    polyBounds[o + 2] = x1 + 5;
    polyBounds[o + 3] = z1 + 5;
    add(x0 - 5, z0 - 5, x1 + 5, z1 + 5, -(i + 1));
  }
  return (x: number, z: number) => {
    const hits = cells.get(cellKey(Math.floor(x / 128), Math.floor(z / 128)));
    if (!hits) return false;
    for (let h = 0; h < hits.length; h++) {
      const entry = hits[h];
      if (entry >= 0) {
        const o = entry * 6;
        const dx = x - boxData[o], dz = z - boxData[o + 1];
        const c = boxData[o + 2], s = boxData[o + 3];
        if (Math.abs(dx * c + dz * s) < boxData[o + 4] && Math.abs(-dx * s + dz * c) < boxData[o + 5]) return true;
      } else {
        const p = -entry - 1;
        const bo = p * 4;
        if (x < polyBounds[bo] || x > polyBounds[bo + 2] || z < polyBounds[bo + 1] || z > polyBounds[bo + 3]) continue;
        const ring = polyRings[p];
        let inside = false;
        for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
          const ax = ring[j], az = ring[j + 1], bx = ring[i], bz = ring[i + 1];
          if ((az > z) !== (bz > z) && x < (bx - ax) * (z - az) / (bz - az) + ax) inside = !inside;
          const dx = bx - ax, dz = bz - az;
          const lenSq = dx * dx + dz * dz;
          const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (lenSq > 1e-8 ? lenSq : 1e-8)));
          const px = x - ax - t * dx, pz = z - az - t * dz;
          if (px * px + pz * pz < 25) return true;
        }
        if (inside) return true;
      }
    }
    return false;
  };
}


export function createBuildingMask(boxes: BoxBuilding[], polys: PolyBuilding[]) {
  const work=buildMask(boxes,polys);
  for(;;){const step=work.next();if(step.done)return step.value;}
}

export async function createBuildingMaskAsync(boxes:BoxBuilding[],polys:PolyBuilding[],pause:()=>Promise<void>){
  const work=buildMask(boxes,polys);
  for(;;){
    const deadline=performance.now()+3;
    do{const step=work.next();if(step.done)return step.value;}while(performance.now()<deadline);
    await pause();
  }
}
