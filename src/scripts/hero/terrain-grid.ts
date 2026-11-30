import type { Heightfield } from './heightfield';
import type { KamoChannel } from './kamo-channel';

/** Keep nearby triangles on the same world lattice across streaming updates. */
function terrainAxis(lo:number,hi:number,center:number,segments:number,anchored:boolean) {
  // A distant viewpoint can be outside the fallback DEM when the outer grid fails to load.
  if (center <= lo || center >= hi) center = (lo + hi) / 2;
  const values=new Float64Array(segments+1),half=Math.floor(segments/4),step=8,radius=half*step;
  const anchorMin=Math.ceil((lo+radius)/step)*step,anchorMax=Math.floor((hi-radius)/step)*step;
  const stable=anchored&&segments>=100&&anchorMin<=anchorMax;
  const anchor=stable?Math.max(anchorMin,Math.min(anchorMax,Math.round(center/step)*step)):center;
  const left=Math.floor(segments/2)-half,right=Math.floor(segments/2)+half;
  for(let i=0;i<=segments;i++) {
    if(stable) {
      values[i]=i<left?anchor-radius-(anchor-radius-lo)*((left-i)/left)**2.1
        :i>right?anchor+radius+(hi-anchor-radius)*((i-right)/(segments-right))**2.1
        :anchor+(i-Math.floor(segments/2))*step;
    } else {
      const u=i/segments*2-1,s=Math.abs(u)**2.1;
      values[i]=u<0?center-(center-lo)*s:center+(hi-center)*s;
    }
  }
  values[0]=lo;values[segments]=hi;
  return values;
}

/** A grid can be filled in batches without showing a partially updated mesh. */
function terrainGrid(hf: Heightfield, center: { x: number; z: number }, segments: number, channel?: KamoChannel,anchored=false) {
  const [minX, minZ, maxX, maxZ] = hf.bounds;
  const n = segments + 1;
  // Snapshot both axes before yielding; the explorer can keep moving meanwhile.
  const xs=terrainAxis(minX,maxX,center.x,segments,anchored),zs=terrainAxis(minZ,maxZ,center.z,segments,anchored);
  const pos = new Float32Array(n * n * 3);
  const write = (first: number, end: number) => { for (let j = first; j < end; j++) {
    const z=zs[j];
    for (let i = 0; i < n; i++) {
      const x = xs[i], k = (j * n + i) * 3;
      pos[k] = x;
      const ground = hf.height(x, z);
      pos[k + 1] = channel ? channel.bed(x, z, ground) : ground;
      pos[k + 2] = z;
    }
  }};
  return { pos, n, write };
}

/** Vertex positions of the warped grid, with each column calculated only once. */
export function terrainPositions(hf: Heightfield, center: { x: number; z: number }, segments: number, channel?: KamoChannel,anchored=false) {
  const grid = terrainGrid(hf, center, segments, channel,anchored);
  grid.write(0, grid.n);
  return grid.pos;
}

/** Keep the current terrain visible while preparing a replacement in short browser tasks. */
export async function terrainPositionsAsync(hf: Heightfield, center: { x: number; z: number }, segments: number,
  channel: KamoChannel | undefined, current: () => boolean, yieldTask: (elapsedMs?: number) => Promise<void>,anchored=true) {
  const grid = terrainGrid(hf, center, segments, channel,anchored);
  for (let row = 0; row < grid.n; row += 8) {
    if (!current()) return null;
    const start = performance.now();
    grid.write(row, Math.min(row + 8, grid.n));
    if (row + 8 < grid.n) await yieldTask(performance.now() - start);
  }
  return current() ? grid.pos : null;
}
